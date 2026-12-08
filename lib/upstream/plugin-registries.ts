// lib/upstream/plugin-registries.ts — the extension-point tables, and how a
// plugin registers into (and is withdrawn from) them.
//
// Each capability is one table. A plugin's apply() fills the tables through its
// PluginCtx; every registration is recorded in that plugin's ledger, so the
// composition root never has to track what to undo — disposePlugin() replays the
// ledger backwards. Adding a capability means adding a table here; the plugin
// contract (lib/upstream/platform-plugin.ts) does not grow with it.
//
// The three pre-existing registries (kinds, login flows, quota plugins) keep
// their own storage and their deferred-initialization machinery; the context
// just becomes their entry point, so a plugin cannot half-register (its kind in
// one place, its login chain in another — that is how intern-ai's login went
// missing once).

import { registerLoginFlow, unregisterLoginFlow, type LoginFlow } from "../account/login-flow.ts";
import { registerQuotaPlugin, unregisterQuotaPlugin, type QuotaPlugin } from "../core/quota-plugin-registry.ts";
import { registerKind, unregisterKind, kindOf } from "./provider-kinds.ts";
import type { PlatformCapability } from "./platform-plugin.ts";
import type {
  PlatformCredentialCheck,
  PlatformLoginFlow,
  PlatformDeliver,
  PlatformHealth,
  PlatformPeriodicJob,
  PlatformPlugin,
  PlatformSessionLogin,
} from "./platform-plugin.ts";
import { registerPlatformPlugin, platformPluginOf, platformPlugins, ensurePlugins } from "./platform-plugin.ts";

/** The extension points a plugin can fill, for pluginStatus() to score against. */
const KNOWN_CAPABILITIES: readonly PlatformCapability[] = [
  "kind",
  "configGroups",
  "login",
  "quota",
  "forward",
  "catalogRefresh",
  "health",
  "credential",
  "startup",
  "job",
];

/**
 * One withdrawable registration in a plugin's ledger.
 *
 * `withdraw` checks that the table still holds what this entry put there, so
 * undoing one plugin never removes a registration somebody else made after it.
 */
interface LedgerEntry {
  capability: PlatformCapability;
  withdraw(): void;
}

/**
 * One extension-point table, with the ledger write folded into register().
 *
 * Registering the same key twice throws: that is a code mistake, not a runtime
 * condition — two candidates for one key leave "which one serves" without an
 * answer, and the second would silently win.
 */
function ledger<T>(name: string) {
  const table = new Map<string, T>();
  return {
    register(owner: string, key: string, capability: PlatformCapability, value: T): void {
      if (table.has(key)) throw new Error(`扩展点 ${name} 的 ${key} 登记了两次（插件 ${owner}）`);
      table.set(key, value);
      ledgerOf(owner).push({
        capability,
        withdraw: () => {
          if (table.get(key) === value) table.delete(key);
        },
      });
    },
    get(key: string): T | undefined {
      return table.get(key);
    },
    has(key: string): boolean {
      return table.has(key);
    },
    entries(): { key: string; value: T }[] {
      return [...table.entries()].map(([key, value]) => ({ key, value }));
    },
  };
}

/** One ledger per plugin id: the registrations to undo, in the order they happened. */
const LEDGERS = new Map<string, LedgerEntry[]>();

function ledgerOf(id: string): LedgerEntry[] {
  let entries = LEDGERS.get(id);
  if (!entries) {
    entries = [];
    LEDGERS.set(id, entries);
  }
  return entries;
}

/** Things a plugin asked to have run when it is withdrawn, in registration order. */
const ON_DISPOSE = new Map<string, (() => void)[]>();

/** Where apply() threw, with the message it threw. Only failed plugins land here. */
const FAILED = new Map<string, string>();

// ------------------------------------------------------------------
// The tables
// ------------------------------------------------------------------

const LOGINS = ledger<LoginFlow<any>>("login");
const QUOTAS = ledger<QuotaPlugin>("quota");
const FORWARDS = ledger<PlatformDeliver>("forward");
const CATALOG_REFRESHES = ledger<(force: boolean) => Promise<void>>("catalogRefresh");
const HEALTHS = ledger<PlatformHealth>("health");
const CREDENTIALS = ledger<PlatformCredentialCheck>("credential");
const STARTUPS = ledger<PlatformSessionLogin>("startup");
const JOBS = ledger<PlatformPeriodicJob>("job");

// ------------------------------------------------------------------
// The context a plugin's apply() receives
// ------------------------------------------------------------------

/**
 * The key this plugin answers under: its kind when it has one, its id when it
 * does not (qiniu, sensenova and the other openai-kind platforms have no kind
 * of their own, and their login chains are keyed by the vendor id).
 */
function keyOf(plugin: PlatformPlugin): string {
  return plugin.kind?.kind ?? plugin.id;
}

export interface PluginCtx {
  readonly id: string;
  login(flow: PlatformLoginFlow): void;
  quota(plugin: QuotaPlugin): void;
  forward(fn: PlatformDeliver): void;
  catalogRefresh(fn: (force: boolean) => Promise<void>): void;
  health(h: PlatformHealth): void;
  credential(c: PlatformCredentialCheck): void;
  startup(s: PlatformSessionLogin): void;
  job(j: PlatformPeriodicJob): void;
  onDispose(fn: () => void): void;
}

function makeCtx(plugin: PlatformPlugin, afterLogin?: () => Promise<void> | void): PluginCtx {
  const id = plugin.id;
  const key = keyOf(plugin);
  const own = <K>(candidate: K, what: string): K => {
    // The key a registration carries must be the key this plugin answers under:
    // a login chain that names another kind would leave the two registries
    // disagreeing about who the platform is.
    if (candidate !== key) throw new Error(`插件 ${id} 的${what}用的是钥匙 ${String(candidate)}，自己的钥匙是 ${key}`);
    return candidate;
  };
  return {
    id,
    login(flow) {
      const k = own(flow.kind, "登录链");
      registerLoginFlow(k, flow.flow);
      LOGINS.register(id, k, "login", flow.flow);
      // The login-flow registry is the storage the panel and the login chain
      // read; the table above only scores the status. Both go when withdrawn.
      ledgerOf(id).push({ capability: "login", withdraw: () => unregisterLoginFlow(k) });
    },
    quota(q) {
      // The quota plugin's id is its own (the panel and the account rows cite
      // it), not this plugin's key; registerQuotaPlugin() already throws on a
      // duplicate id or a colliding baseUrl.
      registerQuotaPlugin(q);
      QUOTAS.register(id, q.id, "quota", q);
      // Same as login: the quota registry is the storage, the table only scores.
      ledgerOf(id).push({ capability: "quota", withdraw: () => unregisterQuotaPlugin(q.id) });
    },
    forward(fn) {
      FORWARDS.register(id, key, "forward", fn);
    },
    catalogRefresh(fn) {
      CATALOG_REFRESHES.register(id, key, "catalogRefresh", fn);
    },
    health(h) {
      HEALTHS.register(id, key, "health", h);
    },
    credential(c) {
      CREDENTIALS.register(id, key, "credential", c);
    },
    startup(s) {
      STARTUPS.register(id, key, "startup", afterLogin ? { ...s, afterLogin } : s);
    },
    job(j) {
      JOBS.register(id, j.id, "job", j);
    },
    onDispose(fn) {
      const fns = ON_DISPOSE.get(id) ?? [];
      fns.push(fn);
      ON_DISPOSE.set(id, fns);
    },
  };
}

/**
 * What the composition root plugs in above a plugin.
 *
 * 名字的意思：这不是「给插件注入」的口子，而是「组合根替这两个位置补上的东西」——
 * 补的都不是厂商插件，而是核心方言（dialectForward）与会话之后的活儿（afterLogin）。
 * What is left for the composition root. All four simulated-client adapters now
 * live in their own vendor directory (lib/<vendor>/deliver.ts) and register
 * themselves through ctx.forward. `dialectForward` covers only the two open
 * platforms (openai, anthropic): they are the core's two dialects, not vendor
 * plugins — no vendor directory, the request implementation lives with the
 * dialect (lib/router/upstreams/open-platform.ts) and lib/kinds/*.ts is a bare
 * declaration. That is the end state, not a debt. A vendor plugin must never
 * use this slot: an adapter that does not register itself through ctx.forward
 * is an adapter left behind in the response layer. `afterLogin` stays because
 * the work that follows a fresh session reads the router's catalogue cache.
 *
 * Neither can be registered from a plugin's own apply(): the vendor files must
 * not import lib/router (their boundary test forbids it). Going through the same
 * ctx and the same ledger keeps withdrawal and status seeing no difference.
 */
export interface PlatformExtras {
  dialectForward?: () => PlatformDeliver;
  afterLogin?: () => Promise<void> | void;
}

/**
 * Register one plugin: its data lands in the plugin registry, its kind in the
 * kind registry, and its apply() fills the extension-point tables.
 *
 * A plugin whose apply() throws is withdrawn whole (its ledger replayed
 * backwards) and recorded as failed with the message it threw; the log says so
 * and the other plugins go on registering. A broken plugin must not take the
 * whole startup down with it.
 */
export function applyPlugin(plugin: PlatformPlugin, inject?: PlatformExtras): void {
  registerPlatformPlugin(plugin);
  const key = keyOf(plugin);
  try {
    plugin.apply?.(makeCtx(plugin, inject?.afterLogin));
    if (inject?.dialectForward) FORWARDS.register(plugin.id, key, "forward", inject.dialectForward());
    if (plugin.kind) {
      registerKind(plugin.kind);
      const kind = plugin.kind;
      ledgerOf(plugin.id).push({ capability: "kind", withdraw: () => unregisterKind(kind.kind) });
    }
  } catch (e) {
    disposePlugin(plugin.id);
    const why = e instanceof Error ? e.message : String(e);
    FAILED.set(plugin.id, why);
    console.error(`[PLUGIN] 平台 ${plugin.id} 登记失败：${why}`);
  }
}

/**
 * Undo one plugin's registrations, ledger last first, then its onDispose hooks.
 *
 * A withdraw that throws is logged and skipped, not raised: undoing is
 * bookkeeping, and one broken hook must not leave the rest of the ledger
 * standing. Afterwards the plugin's status scores empty against the tables.
 */
export function disposePlugin(id: string): void {
  const entries = LEDGERS.get(id) ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    try {
      entries[i].withdraw();
    } catch (e) {
      console.error(`[PLUGIN] 平台 ${id} 撤回 ${entries[i].capability} 失败：${e instanceof Error ? e.message : e}`);
    }
  }
  const hooks = ON_DISPOSE.get(id) ?? [];
  for (let i = hooks.length - 1; i >= 0; i--) {
    try {
      hooks[i]();
    } catch (e) {
      console.error(`[PLUGIN] 平台 ${id} 的 onDispose 抛了：${e instanceof Error ? e.message : e}`);
    }
  }
  LEDGERS.delete(id);
  ON_DISPOSE.delete(id);
  FAILED.delete(id);
}


// ------------------------------------------------------------------
// Status: what a plugin filled, computed from the tables — not stored
// ------------------------------------------------------------------

/**
 * Which capabilities one plugin filled.
 *
 * The answer is computed from the tables (and the two data fields) every time,
 * so withdrawing a registration shows up here without anyone updating a second
 * list. `job` is answered by the ledger, because the job table is keyed by the
 * job's own id, not the plugin's.
 */
function capabilitiesOf(id: string): Set<PlatformCapability> {
  const plugin = platformPluginOf(id);
  const got = new Set<PlatformCapability>();
  if (!plugin) return got;
  // kind 是登记表里的一格（kindOf 查得到才算）：插件身上的数据字段撤不掉，
  // 撤回之后这里必须跟着表走，否则 disposePlugin 之外它永远显示已登记。
  if (plugin.kind !== undefined && kindOf(plugin.kind.kind) !== null) got.add("kind");
  if (plugin.configGroups !== undefined) got.add("configGroups");
  if (LOGINS.has(keyOf(plugin))) got.add("login");
  if (QUOTAS.has(id)) got.add("quota");
  if (FORWARDS.has(keyOf(plugin))) got.add("forward");
  if (CATALOG_REFRESHES.has(keyOf(plugin))) got.add("catalogRefresh");
  if (HEALTHS.has(keyOf(plugin))) got.add("health");
  if (CREDENTIALS.has(keyOf(plugin))) got.add("credential");
  if (STARTUPS.has(keyOf(plugin))) got.add("startup");
  if ((LEDGERS.get(id) ?? []).some((entry) => entry.capability === "job")) got.add("job");
  return got;
}

/** One plugin against the known extension points: what it filled, what it did not. */
export function pluginStatus(id: string): {
  id: string;
  registered: PlatformCapability[];
  missing: PlatformCapability[];
  state: "active" | "failed";
  why: string;
} {
  const registered = capabilitiesOf(id);
  if (!platformPluginOf(id)) {
    return {
      id,
      registered: [],
      missing: [...KNOWN_CAPABILITIES],
      state: "failed",
      why: `没有登记这个插件：${id}`,
    };
  }
  const why = FAILED.get(id) ?? "";
  return {
    id,
    registered: KNOWN_CAPABILITIES.filter((c) => registered.has(c)),
    missing: KNOWN_CAPABILITIES.filter((c) => !registered.has(c)),
    state: why ? "failed" : "active",
    why,
  };
}

/** Every registered plugin, scored the same way. */
export function pluginStatuses(): ReturnType<typeof pluginStatus>[] {
  return platformPlugins().map((plugin) => pluginStatus(plugin.id));
}

// ------------------------------------------------------------------
// The readers: what the callers ask the tables. Every one of them triggers the
// deferred registration first (whoever asks first runs the whole registration),
// the same chain the old platformModuleOf* readers had via ensureModules.
// ------------------------------------------------------------------
/** How requests are handed to this kind's upstream; undefined means not wired. */
export function forwardOf(kind: string): PlatformDeliver | undefined {
  ensurePlugins();
  return FORWARDS.get(kind);
}

/** How this kind answers the health snapshot; undefined means nobody asks. */
export function healthOf(kind: string): PlatformHealth | undefined {
  ensurePlugins();
  return HEALTHS.get(kind);
}

/** Every health handler, for the settle pass that folds each platform's memory in. */
export function healthAll(): PlatformHealth[] {
  ensurePlugins();
  return HEALTHS.entries().map(({ value }) => value);
}

/** How the panel tests this kind's credentials; undefined means no check. */
export function credentialOf(kind: string): PlatformCredentialCheck | undefined {
  ensurePlugins();
  return CREDENTIALS.get(kind);
}
export function startupEntries(): { id: string; key: string; session: PlatformSessionLogin }[] {
  ensurePlugins();
  return STARTUPS.entries().map(({ key, value }) => ({ id: key, key, session: value }));
}

export function periodicJobs(): PlatformPeriodicJob[] {
  ensurePlugins();
  return JOBS.entries().map(({ value }) => value);
}

/** This platform's catalogue refresher, when it declared one. */
export function catalogRefreshOf(key: string): ((force: boolean) => Promise<void>) | undefined {
  ensurePlugins();
  return CATALOG_REFRESHES.get(key);
}
