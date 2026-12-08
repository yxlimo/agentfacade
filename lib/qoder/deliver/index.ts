// lib/qoder/deliver/index.ts — Qoder.
// Qoder's forwarding adapter, in the vendor's own directory.
//
// `toQoder` is what the platform registers (lib/qoder/index.ts) from its own
// `toQoder` is what the platform registers (lib/qoder/index.ts) from its own
// apply(), so nothing above the vendor has to know these names. The generic
// adapters live under lib/router/upstreams/ — those need the router's request
// context; this one only reaches down.

export {
  collectOpenAIChunks,
  extractEffort,
  toQoder,
  toQoderLegacy,
} from "./convert.ts";
export {
  type LegacySleep,
  isRetryableLegacy,
  legacyError,
  legacyWaitMs,
  legacyWithRetry,
} from "./legacy.ts";
