// lib/config.ts — the settings, and where they come from.
//
// Three places, in this order:
//
//   1. the environment — what the deployment sets (process env, then .env)
//   2. the database  — what the management panel writes
//   3. the default in the code
//
// The environment comes first: what the deployment pins, the deployment
// decides. The panel's value is kept in the database all the same, so
// removing the environment variable hands the setting back to the panel.
//
// The service reads every setting once, at startup: the modules ask for their
// settings while they load, and the answers are cached from then on. A change
// in the database therefore takes effect on the next restart, not halfway
// through a request.
//
// The exceptions are the settings that are read on every request — the
// upstream switches, the gateway's own few. Those are marked hot, and
// reloadConfig() picks the new value up: the panel changes one and the next
// request sees it, with no restart.
//
// The credentials (a rotated key in .env must not be shadowed by a stale copy
// in the database) and the paths that decide where the database itself is are
// read through lib/core/env.ts and lib/store/index.ts, not through here — they have
// nowhere else to live.

import { log } from "../core/log.ts";
import { parseBool, readEnvValue } from "../core/env.ts";
import { deleteConfig, getConfig, listConfig, setConfig } from "../store/index.ts";
import { registeredPlatformPlugins } from "../upstream/platform-plugin.ts";
/** Where the value of a setting came from. */
export type ConfigSource = "database" | "environment" | "default";

/** The kind of value a setting holds. */
export type ConfigType = "string" | "boolean" | "number";

/** One setting, as the service sees it. */
export interface Setting {
  key: string;
  type: ConfigType;
  /** The value in the code, when nothing else says otherwise. */
  fallback: string | number | boolean;
  /** The value in effect. */
  value: string | number | boolean;
  source: ConfigSource;
  /** Which panel the setting belongs to. */
  group: string;
}

/**
 * Every setting the service has asked for, in the order it asked.
 *
 * The panel group is not stored here: it is a question about the key, and the
 * platforms that answer it register after many of these settings are first
 * read. Keeping the answer from that moment would file a platform's settings
 * under `general` just because its module was evaluated later.
 */
type StoredSetting = Omit<Setting, "group">;
const settings = new Map<string, StoredSetting>();

/** The answers, cached: a setting is read once. */
const answers = new Map<string, { raw: string; source: ConfigSource }>();

/**
 * The value each setting had when the process started.
 *
 * The panel writes to the database, but the process keeps using the value it
 * read at startup. The two differ means "changed, but not applied yet" — the
 * panel has to say so.
 *
 * The hot settings are the exception: they are read on every request, so
 * reloadConfig() moves their value here too — what is here is what is in use.
 */
const startup = new Map<string, { raw: string; source: ConfigSource }>();

/**
 * The settings that take effect at once.
 *
 * A setting that is read on every request — the upstream switches, the
 * gateway's own few — is hot: the panel changes it, the config is reloaded,
 * and the next request sees the new value. The rest are read once, at
 * startup, into a constant: changing them needs a restart.
 *
 * The caller says which is which: the module that reads a setting on every
 * request marks it hot, and then there is no "changed but not applied yet" for
 * it.
 */
const hot = new Set<string>();

/** Say that a setting is read on every request: it takes effect at once. */
export function markHotSetting(key: string): void {
  hot.add(key);
}

/**
 * Which panel a setting belongs to.
 *
 * A platform declares its own rules so that adding one does not require a
 * branch in this shared layer. Only the gateway's own prefixes stay here,
 * because no platform owns those settings.
 */
export interface ConfigGroupRule {
  /** A rule matches a key prefix, an exact key, or either */
  prefix?: string;
  key?: string;
  group: string;
}

/**
 * The grouping rules, gathered from the platforms that registered.
 *
 * Gathered on the question, not while this file evaluates: the rules live in
 * the platform modules and the composition root registers those lazily, so a
 * table built here would be built before the platforms exist.
 *
 * Gathered from the modules that are registered, without registering anyone.
 * This question is asked while other modules evaluate (a transport reading its
 * port), and registering from here would drag every platform — transports,
 * sessions, credential probes — into a process that only asked for a setting,
 * and those read settings while they load, which opens the database before the
 * caller has said where it is. Late is harmless: a setting's group is resolved
 * again when the snapshot is read, and by then the platforms are registered.
 */
function configGroupRules(): readonly ConfigGroupRule[] {
  return registeredPlatformPlugins().flatMap((plugin) => plugin.configGroups ?? []);
}

export function groupOf(key: string): string {
  for (const rule of configGroupRules()) {
    const byPrefix = rule.prefix !== undefined && key.startsWith(rule.prefix);
    const byKey = rule.key !== undefined && key === rule.key;
    if (byPrefix || byKey) {
      return rule.group;
    }
  }
  if (key.startsWith("ROUTER_") || key.startsWith("HEALTH_") || key.startsWith("REQUIRE_")) return "gateway";
  if (key.startsWith("USAGE_")) return "gateway";
  if (key.startsWith("PERIODIC_")) return "gateway";
  if (key.startsWith("BENEFITS_")) return "benefits";
  return "general";
}

/** The raw value of a setting, and where it came from. */
function resolve(key: string, fallback: string | number | boolean): { raw: string; source: ConfigSource } {
  const cached = answers.get(key);
  if (cached) return cached;

  let raw: string;
  let source: ConfigSource;
  // 环境变量先看：部署里钉住的，部署说了算。
  //
  // 面板写进库的那份留着（环境变量撤了就轮到它），但环境变量在的时候，
  // 用的就是环境变量的值 —— 面板改不动部署钉住的东西。
  const fromEnv = readEnvValue(key);
  const fromDb = getConfig(key);
  if (fromEnv !== null) {
    raw = fromEnv;
    source = "environment";
  } else if (fromDb !== null) {
    raw = fromDb;
    source = "database";
  } else {
    raw = String(fallback);
    source = "default";
  }
  answers.set(key, { raw, source });
  if (!startup.has(key)) startup.set(key, { raw, source });
  return { raw, source };
}

/** Remember the setting, so the snapshot and the panel know about it. */
function remember(key: string, type: ConfigType, fallback: string | number | boolean): void {
  if (settings.has(key)) return;
  settings.set(key, { key, type, fallback, value: fallback, source: "default" });
}

/** A setting as a string. */
export function configString(key: string, fallback: string): string {
  remember(key, "string", fallback);
  const { raw, source } = resolve(key, fallback);
  settings.get(key)!.value = raw;
  settings.get(key)!.source = source;
  return raw;
}

/** A setting as a flag. Anything that is not a yes or a no falls back. */
export function configFlag(key: string, fallback: boolean): boolean {
  remember(key, "boolean", fallback);
  const { raw, source } = resolve(key, fallback);
  const parsed = parseBool(raw);
  const value = parsed ?? fallback;
  settings.get(key)!.value = value;
  settings.get(key)!.source = source;
  return value;
}

/** A setting as a number. Anything that is not a number falls back. */
export function configNumber(key: string, fallback: number): number {
  remember(key, "number", fallback);
  const { raw, source } = resolve(key, fallback);
  const parsed = Number(raw);
  const value = Number.isFinite(parsed) ? parsed : fallback;
  settings.get(key)!.value = value;
  settings.get(key)!.source = source;
  return value;
}

/* ------------------------------------------------------------------ *
 * Writing
 * ------------------------------------------------------------------ */

/** 一个原始的值，按设置的类型变成它该有的样子。 */
function valueOf(setting: StoredSetting, raw: string): string | number | boolean {
  if (setting.type === "boolean") return parseBool(raw) ?? setting.fallback;
  if (setting.type === "number") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : setting.fallback;
  }
  return raw;
}

/**
 * Write a setting to the database.
 *
 * The value is kept in the database. What is *in effect* depends on the
 * environment: a setting the deployment pinned stays pinned — the panel's
 * value waits for the environment variable to go away.
 */
export function configOverride(key: string, value: string): void {
  setConfig(key, value);
  answers.delete(key);
  const setting = settings.get(key);
  if (!setting) return;
  const fromEnv = readEnvValue(key);
  if (fromEnv !== null) {
    setting.source = "environment";
    setting.value = valueOf(setting, fromEnv);
    return;
  }
  setting.source = "database";
  setting.value = valueOf(setting, value);
}

/**
 * Forget the override.
 *
 * The environment says again if it says anything; otherwise the default in
 * the code does.
 */
export function configClear(key: string): void {
  deleteConfig(key);
  answers.delete(key);
  const setting = settings.get(key);
  if (!setting) return;
  const fromEnv = readEnvValue(key);
  if (fromEnv !== null) {
    setting.source = "environment";
    setting.value = valueOf(setting, fromEnv);
    return;
  }
  setting.source = "default";
  setting.value = setting.fallback;
}

/**
 * Read the settings again.
 *
 * The service does not poll the database; a change waits until someone asks
 * for it to be picked up. This is that ask: the panel calls it after writing,
 * and the next request sees the new value.
 *
 * The hot settings are in use from here on: the value the process started with
 * becomes the value it is using, so the panel has nothing to wait for. The
 * rest keep their startup value — they are in a constant somewhere, and only a
 * restart can change that.
 */
export function reloadConfig(): number {
  answers.clear();
  let count = 0;
  for (const setting of settings.values()) {
    // Ask again through the same path, so the source is recorded the same way.
    switch (setting.type) {
      case "boolean":
        configFlag(setting.key, Boolean(setting.fallback));
        break;
      case "number":
        configNumber(setting.key, Number(setting.fallback));
        break;
      default:
        configString(setting.key, String(setting.fallback));
        break;
    }
    count++;
  }
  // The hot settings are read on every request, so the value they had when
  // the process started is the value in use now.
  for (const setting of settings.values()) {
    if (!hot.has(setting.key)) continue;
    const current = answers.get(setting.key);
    if (current) startup.set(setting.key, current);
  }
  return count;
}

/* ------------------------------------------------------------------ *
 * Looking at it
 * ------------------------------------------------------------------ */

/** Every setting the service asked for, with its value, its source and its panel. */
export function configSnapshot(): Setting[] {
  return [...settings.values()].map((s) => ({ ...s, group: groupOf(s.key) }));
}

/**
 * The value a setting had when the process started, and where it came from.
 *
 * `null` for a setting the service never asked for.
 */
export function configStartup(key: string): { raw: string; source: ConfigSource } | null {
  return startup.get(key) ?? null;
}

/**
 * True when the database holds a value the running process has not picked up.
 *
 * The panel writes an override and the config is reloaded, so the settings it
 * can change are in use right away. The ones it cannot change are in a
 * constant somewhere: those wait for a restart.
 */
export function configPendingRestart(): boolean {
  for (const row of listConfig()) {
    const atStart = startup.get(row.key);
    if (!atStart) continue;
    if (atStart.raw !== row.value) return true;
  }
  return false;
}

/** The settings that are written in the database, and nothing else. */
export function configOverrides(): { key: string; value: string; updatedAt: number }[] {
  return listConfig();
}

/**
 * Log the settings that are not the default, and say where the rest came from.
 *
 * This is what makes a setting change visible: an override in the database
 * shows up here with its source, next to the ones the deployment set.
 */
export function logConfig(): void {
  const snapshot = configSnapshot();
  const changed = snapshot.filter((s) => s.source !== "default");
  const bySource = snapshot.reduce<Record<string, number>>((acc, s) => {
    acc[s.source] = (acc[s.source] ?? 0) + 1;
    return acc;
  }, {});
  log.info(
    `[CONFIG] ${snapshot.length} settings (${bySource.database ?? 0} from the database, ` +
      `${bySource.environment ?? 0} from the environment, ${bySource.default ?? 0} default)`,
  );
  for (const s of changed) {
    log.info(`[CONFIG] ${s.key} = ${s.value}  [${s.source}]`);
  }
}
