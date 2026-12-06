// lib/qoder/models.ts — the Qoder model catalog.
//
// The gateway takes model *keys*, not display names. One protocol speaks them
// all — the CLI's own (see lib/qoder/legacy.ts) — and it accepts two key
// vocabularies:
//
//   plain          `auto`, `ultimate`, `efficient`, `qmodel`, `kmodel`, `gmodel`,
//                  `dmodel`, `mmodel`
//   version-pinned `dfmodel` (DeepSeek-Flash), `qfmodel` (Qwen3.8-Flash),
//                  `qmodel_38max` (Qwen3.8-Max), `cmodel` (Cantus),
//                  `smodel` (Sonus), `gfmodel` (GLM-5.3-Flash),
//                  `kmodel_latest` (Kimi-K2.8-Preview) — where the free flash
//                  tiers live
//
// Both vocabularies answer on the same endpoint, in both regions (measured: every
// key above was accepted on the global and the China host). A display name is
// not a key: those come back as `invalid_model_error` / "Unsupported model".
//
// So a model here carries two things: the id clients use, and the key the gateway
// wants. The id is the real model name —
// `deepseek-flash`, not `dfmodel` — because that is what a user recognizes and
// what the router's `qoder/` prefix namespaces.
//
// The gateway also reports which backend a request landed on, in
// `usage.raw_usage.model`. Those are recorded here so a client can tell what it
// really got: `qmodel` is Bailian's Qwen3.7-Plus, `kmodel` is Kimi K2.7-Code,
// `gmodel` is GLM-5, `mmodel` is MiniMax-M2.5, and `auto` is Qoder's own
// qwen3-coder-plus.
//
// Which models are free depends on the account and the current promotion; the
// `billable`/`credits` fields in the usage are the authority, not the name.

import { configString } from "../system/config.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";

export interface QoderModel {
  /** Id clients use. The router prefixes it with `qoder/`. */
  id: string;
  /** Display name. */
  name: string;
  /**
   * Credit multiplier as the Qoder client shows it ("0.5×"). It goes into the
   * label so the model list says what a request costs relative to the others.
   */
  multiplier?: string;
  /** The key the gateway expects. */
  key: string;
  reasoning: boolean;
  /** Backend the gateway reports for this model, when it reports one. */
  backend?: string;
  /**
   * The context window the Qoder client's catalogue advertises.
   *
   * It is absent for a model the catalogue says nothing about: the Qoder client
   * then sends no context window at all and the gateway applies its own.
   */
  context?: number;
  /**
   * The largest answer the model gives, in tokens.
   *
   * The gateway does not enforce it — a request that asks for more gets more —
   * but a client that reads the model list should be told the real number
   * rather than a guess.
   */
  maxOutput: number;
  /**
   * `model` pins one model. `tier` lets Qoder pick the model and only sets how
   * hard it thinks — the tiers are the same capability at different effort
   * levels, so they are exposed as effort variants of one entry rather than as
   * separate models.
   */
  kind: "model" | "tier";
  /** For tiers: the tier key this effort level maps to. */
  tierFor?: (effort: string) => string;
}

/**
 * Effort levels a tier entry accepts.
 *
 * The tiers are the same capability at different thinking budgets, so a client
 * picks one model and asks for an effort level; the proxy maps that to the tier
 * the gateway understands.
 */
export const QODER_EFFORTS = ["low", "medium", "high", "max"] as const;

/**
 * Effort → tier.
 *
 * Only two tiers are known to be reliably available: `auto` does not think, and
 * `ultimate` thinks. The other two (`efficient`, `fast`) sit on backends that are
 * frequently out of capacity, so the default mapping stays on the two that
 * work. Override with `QODER_EFFORT_TIERS=low=efficient,medium=auto,…`.
 */
const DEFAULT_EFFORT_TIERS: Record<string, string> = {
  minimal: "auto",
  low: "auto",
  medium: "auto",
  high: "ultimate",
  max: "ultimate",
};

/** Read the effort → tier mapping, allowing an override from the environment. */
export function effortTiers(): Record<string, string> {
  const raw = configString("QODER_EFFORT_TIERS", "");
  if (!raw.trim()) return DEFAULT_EFFORT_TIERS;
  const map: Record<string, string> = { ...DEFAULT_EFFORT_TIERS };
  for (const pair of raw.split(",")) {
    const [effort, tier] = pair.split("=").map((s) => s?.trim());
    if (effort && tier) map[effort.toLowerCase()] = tier;
  }
  return map;
}

/** The tier an effort level maps to. */
export function tierForEffort(effort: string | undefined): string {
  if (!effort) return "auto";
  return effortTiers()[effort.toLowerCase()] ?? "auto";
}

// The output limits come from the vendors' own documentation, not from the
// gateway: the gateway ignores the value a request asks for and cuts the
// answer at the model's own limit. The sources are the vendors' model pages —
// Alibaba Model Studio for the Qwen family, Moonshot's platform docs for Kimi,
// Zhipu's model pages for GLM, DeepSeek's pricing table, MiniMax's
// documentation — and the numbers follow the model that actually runs behind
// the label (see the `backend` field).
//
// Where the gateway's own label and its backend disagree, the smaller number
// wins: MiniMax-M3.1-Flash is served by M2.5, so M2.5's limit is the one
// that holds.

export const QODER_MODELS: QoderModel[] = [
  // The tier entry: one model, four thinking levels. The tier decides how hard
  // Qoder thinks and which model it lands on.
  {
    id: "auto",
    name: "Auto",
    multiplier: "0.5×",
    key: "auto",
    reasoning: true,
    backend: "qwen3-coder-plus",
    context: 200000,
    maxOutput: 65536,
    kind: "tier",
    tierFor: (effort) => tierForEffort(effort),
  },

  // The plain keys: the vocabulary the client's own catalogue uses.
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus", multiplier: "0.1×", key: "qmodel", reasoning: false, backend: "bailian-qwen3.7-plus", context: 1000000, maxOutput: 131072, kind: "model" },
  // The client's catalogue says nothing about this model's context window, so
  // the Qoder client sends none and the gateway applies its own.
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", multiplier: "0.8×", key: "kmodel", reasoning: false, backend: "oem-kimi-k2.7-code", maxOutput: 32768, kind: "model" },
  { id: "glm-5.3", name: "GLM-5.3", multiplier: "0.8×", key: "gmodel", reasoning: true, backend: "oem-glm-5", context: 180000, maxOutput: 131072, kind: "model" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", multiplier: "0.5×", key: "dmodel", reasoning: true, backend: "oem-deepseek-v4-pro", context: 1000000, maxOutput: 393216, kind: "model" },
  // Qoder's catalog calls this MiniMax-M3.1-Flash, but the gateway reports the
  // backend it actually used as oem-minimax-m2.5 — a different generation. The
  // id keeps Qoder's wording (that is the name the tier is selected by); the
  // display name says what runs.
  // The context window is the vendor's own number for MiniMax-M3.1-Flash
  // (1M). The Qoder client advertises 180000 for it, which is the smaller
  // number its backend takes; the vendor's number is what agents expect, and
  // it is what the model itself supports.
  { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash (→ M2.5)", multiplier: "0.1×", key: "mmodel", reasoning: true, backend: "oem-minimax-m2.5", context: 1000000, maxOutput: 131072, kind: "model" },

  // The version-pinned keys: the free flash tiers live under these.
  { id: "deepseek-flash", name: "DeepSeek-Flash", multiplier: "0×", key: "dfmodel", reasoning: true, context: 1000000, maxOutput: 393216, kind: "model" },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash", multiplier: "0×", key: "qfmodel", reasoning: true, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "qwen3.8-max", name: "Qwen3.8-Max", multiplier: "0.5×", key: "qmodel_38max", reasoning: true, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "qwen3.7-max", name: "Qwen3.7-Max", multiplier: "0.5×", key: "qmodel_latest", reasoning: false, context: 1000000, maxOutput: 131072, kind: "model" },
  { id: "kimi-k3", name: "Kimi-K3", multiplier: "1.4×", key: "kmodel_latest", reasoning: false, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", multiplier: "0.1×", key: "gfmodel", reasoning: true, context: 1000000, maxOutput: 131072, kind: "model" },
  // Cantus is not in the list: the gateway answers "All backends failed" for it,
  // while the other version-pinned models on the same account still work.
  { id: "sonus", name: "Sonus", multiplier: "0×", key: "smodel", reasoning: true, context: 180000, maxOutput: 65536, kind: "model" },
];

export const DEFAULT_MODEL_ID = "auto";

export type QoderRegion = "cn" | "global";

/**
 * The models a region can actually serve.
 *
 * Both regions serve the whole catalogue; what differs is what the region's own
 * gateway has deployed. The CN gateway's catalogue has no `dfmodel`: measured
 * 2026-10-20 it sits in the queue and never clears, so the CN catalogue leaves it
 * out instead of advertising something that cannot answer.
 */
const CN_UNAVAILABLE = new Set(["deepseek-flash"]);

export function qoderModelsForRegion(region: QoderRegion): QoderModel[] {
  if (region === "cn") return QODER_MODELS.filter((m) => !CN_UNAVAILABLE.has(m.id));
  return QODER_MODELS;
}

/** Context window and output cap, as the CLI advertises them. */
export const QODER_CONTEXT_WINDOW = 200000;

/**
 * The limit the simulated client sends upstream.
 *
 * The client's catalogue has no `max_output_tokens` at all — not one model
 * carries it — so the Qoder client falls back to a constant of its own. Decrypted
 * from the client's own catalogue file and confirmed on the wire (a real
 * request, decoded: `parameters.max_tokens` = 32000, over 1800 requests and
 * 15 models): the fallback is 32000 for every model, and the Qoder client's
 * `--max-output-tokens` flag does not change it.
 *
 * The gateway ignores the number and cuts the answer at the model's real
 * limit, so this is about looking like the Qoder client, not about what the model
 * can do.
 */
export const QODER_CLIENT_MAX_TOKENS = 32000;

/** Largest context window any model in the catalog advertises. */
export const QODER_MAX_CONTEXT = 1000000;

const BY_ID = new Map(QODER_MODELS.map((m) => [m.id, m]));

export function getQoderModel(id: string): QoderModel | undefined {
  return BY_ID.get(id);
}

/**
 * The label a client sees: the model's name plus its credit multiplier, the
 * way the Qoder client shows it ("GLM-5.3 0.8×").
 */
export function qoderLabel(model: QoderModel): string {
  return model.multiplier ? `${model.name} ${model.multiplier}` : model.name;
}

/**
 * The multiplier as a number: the Qoder client shows "0.8×", the panel wants 0.8.
 * No multiplier means free (0).
 */
export function qoderCredits(multiplier: string | undefined): number {
  if (!multiplier) return 0;
  const n = Number(String(multiplier).replace(/[×x]/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Resolve a client-visible id to what the gateway wants.
 *
 * A tier entry takes the thinking level from the request and turns it into the
 * tier the gateway knows. An unknown id is passed through unchanged: the
 * gateway rejects it with a clear message, which beats the proxy guessing.
 */
export function resolveModelRoute(
  id: string,
  effort?: string,
  region: QoderRegion = "global",
): { model: QoderModel | undefined; key: string } {
  const known = BY_ID.get(id);
  if (!known) return { model: undefined, key: id };
  if (known.kind === "tier") {
    // The CN catalog has no `ultimate`/`efficient` tier, so a tier request
    // there always lands on `auto`.
    if (region === "cn") return { model: known, key: known.key };
    return { model: known, key: known.tierFor?.(effort ?? "") ?? known.key };
  }
  return { model: known, key: known.key };
}

/**
 * 这个平台的目录：客户端菜单里那一份。
 *
 * 平台的行说了算模型是哪些（见 lib/upstream/catalog-models.ts），这里只把自家那张
 * 表的字段摆成目录的形状 —— 与 workbuddyLabel 同一个位置的角色。
 */
export function qoderCatalogModels(models: QoderModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: qoderLabel(m),
    reasoning: m.reasoning,
    toolCall: true,
    contextWindow: m.context,
    maxOutputTokens: m.maxOutput,
    // A tier accepts a thinking level; a pinned model either thinks or does not,
    // and the list says which.
    ...(m.kind === "tier" ? { effortOptions: [...QODER_EFFORTS] } : {}),
    ...(m.backend ? { backend: m.backend } : {}),
    credits: qoderCredits(m.multiplier),
  }));
}
