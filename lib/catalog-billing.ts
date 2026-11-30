// lib/catalog-billing.ts — what an upstream's /models says about billing, in one shape.
//
// A price belongs to the model reply, not to the platform row that fetched it
// A lookup keyed by the row's id or kind mixes a user-named instance with a platform
// template, and every new reply shape has to be added to a table before it can be read
// Here every model object is searched with the same field families and containers, so
// a platform nobody registered still reports whatever price its own reply stated
//
// Units and currencies are taken from the reply or not taken at all
// An undeclared unit stays "unknown" and its number is reported unchanged; inferring
// per-million from the size of a number would print a price six orders of magnitude
// away from the truth
// The one piece of arithmetic here is a declared per-token price becoming per-million
//
// A discounted model reports the price in force, because that is what a request costs
// A time window carries only its factor: the nested `when` expression would need a
// second parser before it could be shown, so half of it is not carried at all

/** How a model is charged */
export type BillingMode = "token" | "multiplier" | "none";

/** The currencies an upstream can state. Anything else is treated as unreported */
export type BillingCurrency = "CNY" | "USD";

/**
 * The basis as the upstream stated it
 *
 * "unknown" is not "per million by default": without a declaration the number cannot
 * be normalised, and guessing one would print a price that is off by six orders of
 * magnitude
 */
export type BillingUnit = "per_million" | "per_token" | "unknown";

/** One model's billing, platform-independent */
export interface ModelBilling {
  mode: BillingMode;
  /**
   * The basis the reply stated, or "unknown" when it stated none
   *
   * This is separate from `unknown`: a price with an unknown basis is still a price,
   * while `unknown` means the reply was not a price at all
   */
  unit?: BillingUnit;
  /** Only in token mode; absent when the upstream does not say which currency */
  currency?: BillingCurrency;
  /** Scaled to per million only when the reply declared a per-token basis */
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  /** Multiplier billing, e.g. ×0.15 */
  credits?: number;
  /** Time-of-day multipliers, copied as the upstream reports them */
  multipliers?: { factor: number; note?: string }[];
  /**
   * The upstream answered, but not with a price
   * Callers show nothing for this model rather than 0 — see the rule in `readModelBilling`
   */
  unknown?: boolean;
  /**
   * This billing came from a person's override, not from the upstream
   *
   * It states where the value came from, not whether it differs: an override that
   * repeats the upstream's own numbers is still `overridden`. Callers label the
   * price with it; nothing may infer it by comparing values
   */
  overridden?: boolean;
}

/**
 * The billing a person wrote for one model, before it is checked
 *
 * Every field is optional: a missing `mode` is "nobody said", which is not the
 * same as `mode: "none"` — that one is a person stating the model is not charged
 * for at all
 */
export interface BillingOverride {
  mode?: string;
  currency?: string;
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  multiplier?: number;
}

/** The three modes a person may pick */
const OVERRIDE_MODES: BillingMode[] = ["none", "token", "multiplier"];

/**
 * What is wrong with one billing override, or null when it is fine
 *
 * The message names the field instead of saying "invalid": a row carries four
 * boxes, and "invalid" alone would leave a person hunting through them
 */
export function billingOverrideProblem(billing: BillingOverride): string | null {
  if (billing.mode !== undefined && !OVERRIDE_MODES.includes(billing.mode as BillingMode)) {
    return `billing mode is not one of ${OVERRIDE_MODES.join("/")}: ${billing.mode}`;
  }
  if (billing.currency !== undefined) {
    const currency = billing.currency.trim().toUpperCase();
    // Only these two: another code has no symbol and no rate to normalise against,
    // so storing one would just print a string the panel cannot read
    if (currency !== "CNY" && currency !== "USD") {
      return `billing currency is not CNY/USD: ${billing.currency}`;
    }
  }
  for (const [field, value] of [
    ["inputPerMillion", billing.inputPerMillion],
    ["outputPerMillion", billing.outputPerMillion],
    ["cacheReadPerMillion", billing.cacheReadPerMillion],
    ["multiplier", billing.multiplier],
  ] as [string, number | undefined][]) {
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return `billing ${field} is not a non-negative number: ${String(value)}`;
    }
  }
  return null;
}

/**
 * The billing a person wrote, as the catalogue carries it
 *
 * `mode` absent means no override at all: the caller keeps whatever it had
 *
 * Only the fields the chosen mode reads are carried — a price left over from the
 * mode a person switched away from would otherwise sit in the catalogue looking
 * current. Note the two meanings of `none` meeting here: a person writes it for
 * "not charged", while the reader in this file uses it for "nothing to report";
 * `overridden` is what tells them apart downstream
 */
export function overrideBilling(billing: BillingOverride): ModelBilling | undefined {
  const mode = billing.mode as BillingMode | undefined;
  if (mode === undefined) return undefined;
  if (mode === "none") return { mode: "none", overridden: true };
  if (mode === "multiplier") {
    return billing.multiplier === undefined
      ? { mode: "multiplier", overridden: true }
      : { mode: "multiplier", credits: billing.multiplier, overridden: true };
  }
  const out: ModelBilling = { mode: "token", overridden: true };
  const currency = billing.currency?.trim().toUpperCase();
  if (currency === "CNY" || currency === "USD") out.currency = currency;
  if (billing.inputPerMillion !== undefined) out.inputPerMillion = billing.inputPerMillion;
  if (billing.outputPerMillion !== undefined) out.outputPerMillion = billing.outputPerMillion;
  if (billing.cacheReadPerMillion !== undefined) {
    out.cacheReadPerMillion = billing.cacheReadPerMillion;
  }
  return out;
}

type Role = "input" | "output" | "cacheRead";

// Field families, folded to letters and digits so case and separators do not matter
// An input role is also found in `input_price_per_million` and `prompt_price`
const INPUT_KEYS = new Set([
  "input",
  "inputprice",
  "prompt",
  "promptprice",
  "inputpricepermillion",
  "promptpricepermillion",
]);
const OUTPUT_KEYS = new Set([
  "output",
  "outputprice",
  "completion",
  "completionprice",
  "outputpricepermillion",
  "completionpricepermillion",
]);
// `cached_prompt` is the name typed array entries use for a cache read
const CACHE_KEYS = new Set([
  "cacheread",
  "cachereadprice",
  "cachedinput",
  "inputcacheread",
  "cachedprompt",
  "cachereadpricepermillion",
]);
// A value field only prices a role when the role comes from its parent object or
// from a sibling `type` / `role`; `read` is the leaf of a nested `cache.read`
const VALUE_KEYS = new Set(["price", "cost", "costusd", "costcny", "amount", "read"]);
// Containers that hold counts, lists or superseded prices, never a current price
// `discount_pricing` is the price a model was cut from; `effective_pricing` is read
const SKIP_KEYS = new Set([
  "limit",
  "limits",
  "usage",
  "modalities",
  "discountpricing",
  "multipliers",
]);
const META_KEYS = new Set(["unit", "currency", "type", "role"]);

// Every object in a reply is descended into, so the model itself and wrappers such
// as `billing`, `price`, `price_info`, `token_pricing`, `model_pricing` and modality
// arrays are covered without being named here. The three below carry precedence:
// a currently effective price beats a listed one, which beats a nested `cost` tree
// Paths not under any of them come last; count containers and superseded prices
// are skipped above instead of being mistaken for a current quote
const CONTAINER_RANKS = ["effectivepricing", "pricing", "cost"];

const MAX_DEPTH = 12;

function fold(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A case-insensitive string field, or undefined when it is absent or not a string */
function stringField(node: Record<string, unknown>, wanted: string): string | undefined {
  for (const key of Object.keys(node)) {
    if (fold(key) !== wanted) continue;
    const value = node[key];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
}

function roleOfKey(key: string): Role | undefined {
  if (INPUT_KEYS.has(key)) return "input";
  if (OUTPUT_KEYS.has(key)) return "output";
  if (CACHE_KEYS.has(key) || key === "cache") return "cacheRead";
  return undefined;
}

function roleOfType(value: unknown): Role | undefined {
  const type = fold(typeof value === "string" ? value : "");
  if (type === "prompt" || type === "input") return "input";
  if (type === "completion" || type === "output") return "output";
  if (CACHE_KEYS.has(type) || type === "cache") return "cacheRead";
  return undefined;
}

/** A declared unit, or undefined when there is no declaration to interpret */
function unitOf(value: unknown): BillingUnit | undefined {
  const text = fold(typeof value === "string" ? value : "");
  if (text === "token" || text === "tokens" || text === "pertoken" || text === "pertokens") {
    return "per_token";
  }
  if (["million", "1m", "per1m", "per1mtokens", "permillion", "permilliontokens"].includes(text)) {
    return "per_million";
  }
  // A declaration we cannot interpret is not a licence to guess
  return text ? "unknown" : undefined;
}

function unitOfKey(key: string): BillingUnit | undefined {
  if (key.endsWith("permillion") || key.endsWith("per1mtokens")) return "per_million";
  if (key.endsWith("pertoken") || key.endsWith("tokenprice")) return "per_token";
  return undefined;
}

function currencyOf(value: unknown): BillingCurrency | undefined {
  const text = String(value ?? "").trim().toUpperCase();
  return text === "CNY" || text === "USD" ? text : undefined;
}

function currencyOfKey(key: string): BillingCurrency | undefined {
  if (key.endsWith("usd")) return "USD";
  if (key.endsWith("cny")) return "CNY";
  return undefined;
}

function rankOf(segments: string[]): number {
  for (let rank = 0; rank < CONTAINER_RANKS.length; rank++) {
    if (segments.includes(CONTAINER_RANKS[rank])) return rank;
  }
  return CONTAINER_RANKS.length;
}

/** A number from what the upstream sent, or undefined when it has nothing to say */
function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  // Number("") is 0, which would turn "no price" into "free"
  if (!text) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

interface Candidate {
  role: Role;
  value: number;
  unit: BillingUnit;
  currency?: BillingCurrency;
  rank: number;
}

/**
 * Walk one reply and collect every leaf that could be a price
 *
 * The role comes from a role field at the leaf, an ancestor key such as `input`,
 * or a sibling `type` on a typed array entry. The unit and currency come from the
 * nearest declaration on the way down, then from the leaf's own field name. Their
 * absence is carried as "unknown" and "not stated" rather than filled with a guess
 */
function collectPrices(
  node: unknown,
  segments: string[],
  roleHint: Role | undefined,
  unitHint: BillingUnit | undefined,
  currencyHint: BillingCurrency | undefined,
  candidates: Candidate[],
  depth: number,
): void {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index++) {
      collectPrices(node[index], segments, roleHint, unitHint, currencyHint, candidates, depth + 1);
    }
    return;
  }
  const object = node as Record<string, unknown>;
  const localUnit = unitOf(stringField(object, "unit")) ?? unitHint;
  const localCurrency = currencyOf(stringField(object, "currency")) ?? currencyHint;
  const typedRole = roleOfType(stringField(object, "type") ?? stringField(object, "role"));
  for (const key of Object.keys(object)) {
    const folded = fold(key);
    if (META_KEYS.has(folded) || SKIP_KEYS.has(folded)) continue;
    const value = object[key];
    if (value === null || value === undefined) continue;
    const nestedRole = roleOfKey(folded) ?? typedRole ?? roleHint;
    if (typeof value === "object") {
      collectPrices(value, [...segments, folded], nestedRole, localUnit, localCurrency, candidates, depth + 1);
      continue;
    }
    const amount = toNumber(value);
    if (amount === undefined) continue;
    const role = roleOfKey(folded) ?? (VALUE_KEYS.has(folded) ? nestedRole : undefined);
    if (!role) continue;
    candidates.push({
      role,
      value: amount,
      unit: localUnit ?? unitOfKey(folded) ?? "unknown",
      currency: localCurrency ?? currencyOfKey(folded),
      rank: rankOf(segments),
    });
  }
}

/** A scalar `credits` anywhere in the reply: a price expressed as a factor */
function findCredits(node: unknown, depth: number): number | undefined {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findCredits(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const object = node as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (fold(key) !== "credits") continue;
    const value = toNumber(object[key]);
    if (value !== undefined) return value;
  }
  for (const value of Object.values(object)) {
    const found = findCredits(value, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Every `{ factor }` under a `multipliers` array, in upstream order */
function findMultipliers(node: unknown, depth: number): { factor: number }[] {
  if (depth > MAX_DEPTH || node === null || typeof node !== "object") return [];
  const out: { factor: number }[] = [];
  if (Array.isArray(node)) {
    for (const item of node) {
      out.push(...findMultipliers(item, depth + 1));
    }
    return out;
  }
  const object = node as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    const value = object[key];
    if (fold(key) === "multipliers" && Array.isArray(value)) {
      for (const row of value) {
        const factor = toNumber((row as { factor?: unknown } | null)?.factor);
        // Only the factor travels: `when` is a nested time-window expression, and
        // inventing a readable note for it would be a second parser for the same data
        if (factor !== undefined) out.push({ factor });
      }
      continue;
    }
    out.push(...findMultipliers(value, depth + 1));
  }
  return out;
}

/** A per-token price as a per-million one, minus the binary noise of the scaling */
function perMillion(value: number, unit: BillingUnit): number {
  if (unit !== "per_token") return value;
  // 0.0000032 × 1e6 is 3.1999999999999997 in binary floating point; a price with
  // twelve significant digits is exact enough and keeps the noise out of the panel
  return Number((value * 1e6).toPrecision(12));
}

/**
 * The two names a platform row carries, for callers that still pass them
 *
 * The parser no longer looks either name up: a price is a statement in the model
 * reply, so the row's identity has no say in what it reports
 */
export interface BillingSubject {
  /** The platform row's id */
  id?: string;
  /** The kind (template) the row was created from */
  kind: string;
}

/** Read one model's billing; the platform row's names are not part of the reading */
export function billingFor(_subject: BillingSubject | undefined, model: unknown): ModelBilling {
  return readModelBilling("", model);
}

/**
 * Read one model's billing from the fields its reply actually carries
 *
 * The first argument is kept for callers that name a platform; it does not select
 * a reader. A model with no price is `mode: "none"` — normal, not an error
 *
 * The rule that matters: **0 is not free unless the reply states a currency.** A
 * reply that gives every role at 0 with no currency has not priced the model, so
 * the answer is `unknown: true` with no price fields and the panel shows nothing
 * A reply that states a currency and says 0 has a genuinely free model, and 0 is
 * reported as 0. An undeclared unit never gets inferred from the number's size
 */
export function readModelBilling(_platform: string, model: unknown): ModelBilling {
  const candidates: Candidate[] = [];
  collectPrices(model, [], undefined, undefined, undefined, candidates, 0);
  const best = new Map<Role, Candidate>();
  for (const candidate of candidates) {
    const previous = best.get(candidate.role);
    if (!previous || candidate.rank < previous.rank) best.set(candidate.role, candidate);
  }
  const chosen = ["input", "output", "cacheRead"].map((role) => best.get(role as Role));
  const priced = chosen.some((candidate) => candidate !== undefined);
  const credits = findCredits(model, 0);
  const multipliers = findMultipliers(model, 0);

  if (!priced) {
    // A model can be billed purely by multiplier; a bare factor still says something
    if (credits !== undefined) {
      return multipliers.length ? { mode: "multiplier", credits, multipliers } : { mode: "multiplier", credits };
    }
    return multipliers.length ? { mode: "multiplier", multipliers } : { mode: "none" };
  }

  const states = chosen.filter((candidate): candidate is Candidate => candidate !== undefined);
  const units = new Set(states.map((candidate) => candidate.unit));
  const unit: BillingUnit =
    units.size === 1 ? [...units][0] : "unknown";
  const declared = new Set<BillingCurrency>();
  for (const candidate of states) {
    if (candidate.currency) declared.add(candidate.currency);
  }
  const currency = declared.size === 1 ? [...declared][0] : undefined;
  const allZero = states.every((candidate) => candidate.value === 0);

  // No currency on an all-zero reply is how an upstream says it has no price to give
  if (currency === undefined && allZero) return { mode: "token", unit, unknown: true };

  const billing: ModelBilling = { mode: "token", unit };
  if (currency) billing.currency = currency;
  const [input, output, cacheRead] = chosen;
  if (input) billing.inputPerMillion = perMillion(input.value, input.unit);
  if (output) billing.outputPerMillion = perMillion(output.value, output.unit);
  if (cacheRead) billing.cacheReadPerMillion = perMillion(cacheRead.value, cacheRead.unit);
  if (credits !== undefined) billing.credits = credits;
  if (multipliers.length) billing.multipliers = multipliers;
  return billing;
}
