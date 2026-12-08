// lib/upstream/forward/stream-limits.ts — the two stream gates and their defaults.
//
// The gate that ends a quiet upstream is ours; the ceiling it may be turned up
// to, and the reason the layer below has to stay looser, live one layer down
// (lib/core/stream-limits.ts) because three layers read that number: the gates
// here, the panel's write path (lib/admin/config.ts), and the fetch layer
// (lib/core/fetch-dispatcher.ts). Re-exported here so a reader of the gates
// does not have to know where the number went.
import { STREAM_LIMIT_MAX_MS } from "../../core/stream-limits.ts";

export { STREAM_LIMIT_MAX_MS };

/**
 * How long to wait for the upstream's first frame (milliseconds) — the
 * default of ROUTER_FIRST_FRAME_MS.
 *
 * Reasoning models often need two minutes or more before the first token, so
 * this is measured separately from the mid-stream limit: a normal thinking
 * stream must not be cut by the shorter mid-stream window.
 */
export const STREAM_FIRST_FRAME_DEFAULT_MS = 300_000;

/**
 * How long a gap between two frames may last (milliseconds) — the default of
 * ROUTER_STREAM_IDLE_MS.
 *
 * Tens of seconds of silence is normal in a reasoning stream; more than this
 * means the upstream is hanging, not thinking.
 */
export const STREAM_IDLE_DEFAULT_MS = 180_000;

/**
 * Bring a configured limit into the allowed range.
 *
 * Zero and negative values are kept as they are: they mean "the gate is off",
 * which is a deliberate choice (the self-tests need it) and is warned about
 * wherever it is read. Anything above the ceiling is pulled down to it, so no
 * configuration can make the gate stricter than the layer below it.
 *
 * Non-finite values are decided here too, so none of them can slip through to
 * a `setTimeout` (Node clamps an out-of-range delay to 1ms, which would cut a
 * quiet stream almost immediately):
 *
 *   - `Infinity` is "too large", so it is clamped to the ceiling.
 *   - `-Infinity` is "the gate is off", the same as 0 and negatives.
 *   - `NaN` has no decidable meaning from this signature alone (it could be a
 *     bug upstream of us), so it is returned as-is and the caller decides the
 *     fallback. `idleGates` does that explicitly and warns.
 */
export function clampStreamLimit(value: number): number {
  // Infinity is the one non-finite value that is simply "too large": clamp it.
  if (value === Infinity) return STREAM_LIMIT_MAX_MS;
  // -Infinity means the gate is off, like 0 and negatives. Keep it.
  if (value === -Infinity) return value;
  // NaN has no decidable semantics here: hand it back to the caller, which
  // knows which default to fall back to (see idleGates in deliver.ts).
  if (Number.isNaN(value)) return value;
  // 0 or negative: the gate is off. Not a value to clamp.
  if (value <= 0) return value;
  return value > STREAM_LIMIT_MAX_MS ? STREAM_LIMIT_MAX_MS : value;
}

/**
 * Was this value pulled down to the ceiling?
 *
 * The write path tells the operator when this is true ("your value was
 * accepted at the ceiling") instead of silently changing what they asked
 * for. `Infinity` counts as capped (it is clamped to the ceiling);
 * `-Infinity` and `NaN` do not (they are kept / handed back, not clamped).
 */
export function streamLimitWasCapped(value: number): boolean {
  return value === Infinity || (Number.isFinite(value) && value > STREAM_LIMIT_MAX_MS);
}
