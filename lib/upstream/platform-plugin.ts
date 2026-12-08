// lib/upstream/platform-plugin.ts — what one platform is, and how it registers.
//
// A platform's capabilities used to be registered from places that did not know
// about each other: side-effect imports in lib/kinds/index.ts, another list in
// lib/admin/login/sessions.ts, a third in lib/core/quota-plugins.ts. Adding a
// platform meant editing several lists, and deleting one line from one of them
// broke a platform silently — intern-ai's login chain went missing that way.
//
// Now each platform exports one PlatformPlugin and the composition root
// (lib/runtime/platform-modules.ts) applies it, in one order that is readable
// top to bottom.
//
// The plugin is data plus one hook. What a platform *is* (its kind, which panel
// section its settings belong to) sits on the object; what it *does* is
// registered from apply() into the extension-point tables
// (lib/upstream/plugin-registries.ts). Adding a capability means adding a table
// there — the plugin shape does not grow with it.
//
// This file is a leaf: no domain imports, only `import type` from the registries
// it names, so whoever imports it during evaluation cannot drag the app graph in.
// Reading the table is importing this file; making registration happen is
// importing the composition root.

import type { ProviderKind } from "./provider-kinds.ts";
import type { PluginCtx } from "./plugin-registries.ts";
import type { LoginFlow } from "../account/login-flow.ts";
import type { QuotaPlugin } from "../core/quota-plugin-registry.ts";
import type { LoginOutcome } from "../account/login.ts";
// The panel grouping a platform owns. The rule shape is the settings layer's
// (lib/system/config.ts), not this file's: this file only says a platform may
// carry some, so that the settings layer can ask instead of listing vendors.
import type { ConfigGroupRule } from "../system/config.ts";
// The capability slots below are typed by the layers that call them: the contract
// states the shape and imports nothing it runs. `import type` is erased, so this
// file stays a leaf at run time even though the names come from the router.
import type Koa from "koa";
import type { Json } from "../core/json.ts";
import type { HealthSnapshot } from "./provider-kinds.ts";
import type { ProviderRow } from "../platform/providers.ts";
import type { UpstreamContext } from "../router/upstreams/index.ts";
import type { Route } from "../route/routes.ts";
import type { Dialect } from "../router/handle/shared.ts";

/**
 * One login chain together with the kind it answers for.
 *
 * The kind string travels with the flow because registerLoginFlow() is keyed by
 * it and the panel asks by kind: a provider row says which kind it is, and the
 * kind says how to log in.
 */
export interface PlatformLoginFlow {
  kind: string;
  flow: LoginFlow<any>;
}

/**
 * One request handed to this platform's upstream.
 *
 * One object instead of six positional arguments: the adapter reads the fields
 * it needs by name, so adding one does not shift every adapter's parameter list.
 *
 *
 * An adapter lives wherever it belongs: lib/router/upstreams/ for the ones that
 * still need the router's request context, lib/<vendor>/deliver/ for the ones
 * that only reach down. A plugin that owns its adapter fills this slot from its
 * own apply(); the composition root fills it for the rest.
 */
export interface ForwardRequest {
  readonly uctx: UpstreamContext;
  readonly body: Json;
  readonly route: Route;
  readonly dialect: Dialect;
  readonly stream: boolean;
  readonly ctx: Koa.Context;
}

export type PlatformDeliver = (req: ForwardRequest) => Promise<void>;

/**
 * How this platform answers the health snapshot.
 *
 * The snapshot is handed over whole rather than a bucket: every platform writes
 * its own row in its own bucket, and the shape of that row is a vendor fact, so
 * the vendor owns it. The caller only decides *when* it is asked.
 *
 * `settle` is for what one round cannot learn by asking — a claim recorded when
 * it was taken, for instance — merged after every account has answered.
 */
export interface PlatformHealth {
  refresh(row: ProviderRow, snapshot: HealthSnapshot): Promise<void>;
  settle?(snapshot: HealthSnapshot): void;
}

/** What the panel's "test this credential" asks a platform. */
export interface PlatformCredentialCheck {
  test(account: ProviderRow): Promise<{ ok: boolean; message: string }>;
  refresh(account: ProviderRow, credentialId: string): Promise<{ ok: boolean; message: string; generation: number }>;
}

/**
 * The startup login, in the platform's own words.
 *
 * `describe` exists because what is worth printing differs per platform (a
 * generation counter, minutes left, nothing at all); `afterLogin` because the
 * work that only makes sense with a fresh session — a catalogue that needs the
 * token, a check-in — belongs to the platform that owns both.
 */
export interface PlatformSessionLogin {
  ensure(providerId: string): Promise<LoginOutcome>;
  describe(providerId: string): string | Promise<string>;
  afterLogin?(): Promise<void> | void;
}

/**
 * One thing on the periodic timer.
 *
 * The timer knows nothing about what a job does; a platform with nothing
 * periodic contributes no jobs, and a platform that has one adds it here instead
 * of the timer growing a branch for it.
 */
export interface PlatformPeriodicJob {
  /** Names the job in the log and in the "already ran this round" bookkeeping. */
  readonly id: string;
  readonly intervalMs: number;
  run(): Promise<void>;
}

/**
 * What one platform is.
 *
 * Only `id` is required. Everything else is data the platform carries on itself,
 * plus one optional hook: apply() registers the behaviors into the
 * extension-point tables (lib/upstream/plugin-registries.ts). A platform with
 * nothing at all (xinghuo) still gets a plugin.
 */
export interface PlatformPlugin {
  /** The vendor id this plugin speaks for: minimax, qoder, sensenova, … */
  readonly id: string;
  readonly kind?: ProviderKind;
  /**
   * Which panel section this platform's settings belong to.
   *
   * The settings layer asks the registry instead of carrying a list of vendor
   * prefixes: a platform that adds or renames a section declares it here and
   * touches no shared file. The rules are tried in PLATFORM_ORDER, then in
   * registration order for the ids it does not list, so a shorter prefix must
   * be listed after the longer one that starts with it.
   */
  readonly configGroups?: readonly ConfigGroupRule[];
  /**
   * Register this platform's behaviors into the extension-point tables.
   *
   * Called by the composition root at registration time — never while modules
   * evaluate, which is why reading a neighbour's constant here is safe (the
   * graph's cycles only bite during evaluation). Registration is withdrawable:
   * the context records every registration, and disposePlugin() undoes them.
   */
  apply?(ctx: PluginCtx): void;
}

/**
 * The extension points a plugin can fill, named as the registries name them.
 *
 * Two of them are data on the plugin itself (kind, configGroups); the rest are
 * the tables in lib/upstream/plugin-registries.ts. pluginStatus() computes
 * registered/missing against this list, so "what does this platform still not
 * bring" is an answer about the extension points, not about a second list.
 */
export type PlatformCapability =
  | "kind"
  | "configGroups"
  | "login"
  | "quota"
  | "forward"
  | "catalogRefresh"
  | "health"
  | "credential"
  | "startup"
  | "job";

/**
 * The order the registries hand back, which is the order the panel shows.
 *
 * It lives here, as data, because registration order stopped deciding it: the
 * registries initialize on their first query (the module graph has cycles, so
 * registering while modules evaluate reads a neighbour's constants before they
 * exist), and the two open-platform kinds arrive through factories rather than
 * through a platform plugin. Without this table the list would depend on which
 * registry a caller happened to ask first.
 */
export const PLATFORM_ORDER: readonly string[] = ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"];

/** Where an id sits in PLATFORM_ORDER; ids nobody listed sort after the listed ones. */
export function platformOrderIndex(id: string): number {
  const index = PLATFORM_ORDER.indexOf(id);
  return index === -1 ? PLATFORM_ORDER.length : index;
}

const PLUGINS: PlatformPlugin[] = [];
const BY_ID = new Map<string, PlatformPlugin>();

// Registration is deferred to the first question, not done while modules
// evaluate: the graph has cycles, so a registration that runs during evaluation
// reads whichever neighbour is half-built (that used to be a ReferenceError).
const initializers: (() => void)[] = [];
let initialized = false;

/**
 * Queue one registration for the first query, or run it now if that already
 * happened.
 */
export function addPlatformPluginInitializer(fn: () => void): void {
  if (initialized) {
    fn();
    return;
  }
  initializers.push(fn);
}

/** 导出给读者：问表的人也该触发登记（谁先问，谁把整份登记跑起来）。 */
export function ensurePlugins(): void {
  if (initialized) return;
  // Set before running anything: an initializer that registers again must not
  // start a second pass over the list.
  initialized = true;
  for (const fn of initializers) fn();
}

/**
 * Register one platform plugin.
 *
 * Registering the same id twice throws: that is a code mistake, not a runtime
 * condition. Two plugins under one id leave "which one is the platform" without
 * an answer, and the second one would silently win.
 */
export function registerPlatformPlugin(plugin: PlatformPlugin): PlatformPlugin {
  // 同 registerKind：手工登记先让组合根登记完。
  ensurePlugins();
  if (BY_ID.has(plugin.id)) throw new Error(`平台插件 ${plugin.id} 登记了两次`);
  BY_ID.set(plugin.id, plugin);
  PLUGINS.push(plugin);
  return plugin;
}

/** One platform plugin; null when nothing registered under that id. */
export function platformPluginOf(id: string): PlatformPlugin | null {
  ensurePlugins();
  return BY_ID.get(id) ?? null;
}

/**
 * The plugin that answers for one kind string.
 *
 * The provider row says which kind its platform is, and the kind is what the
 * router and the panel hold at hand; the plugin is looked up from it rather than
 * the callers keeping a table of their own. A kind no plugin declares (the
 * open-platform kinds) answers null.
 */
export function platformPluginOfKind(kind: string): PlatformPlugin | null {
  ensurePlugins();
  return PLUGINS.find((plugin) => plugin.kind?.kind === kind) ?? null;
}
/** Every registered plugin, in PLATFORM_ORDER. */
export function platformPlugins(): PlatformPlugin[] {
  ensurePlugins();
  return sortedPlugins();
}

function sortedPlugins(): PlatformPlugin[] {
  return [...PLUGINS].sort((a, b) => platformOrderIndex(a.id) - platformOrderIndex(b.id));
}

/**
 * The plugins that have registered so far, in PLATFORM_ORDER, without
 * registering anyone.
 *
 * For the questions asked while other modules evaluate — the settings layer
 * asking which panel a key belongs to. Registering from there would pull every
 * platform plugin into a process that only wanted a setting, and those modules
 * read their settings (and so the database) while they load: a caller that has
 * not pointed the data directory anywhere yet would open the real one first.
 * Being late is harmless for this question, because it is asked again whenever
 * the answer is used.
 */
export function registeredPlatformPlugins(): PlatformPlugin[] {
  return sortedPlugins();
}
