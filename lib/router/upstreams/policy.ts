// lib/router/upstreams/policy.ts — one upstream's accounts, under its policy.
//
// Every adapter runs its call through underPolicy: the platform's policy
// picks the account, the account is skipped while it cools down, and the
// failure is shaped into what the client sees. UpstreamContext is what an
// adapter is handed.
//
// The implementation lives in ./policy/ (failure, retry, status, engine).
// This file stays the place the adapters import from, so the names below are
// the same ones as before the split.

export {
  type UpstreamContext,
  type PlatformProfile,
  underPolicy,
} from "./policy/engine.ts";
export {
  ATTEMPT_BUDGET_DEFAULT_MS,
  rateLimitWaitMs,
  rateWaitedOf,
  resendSameUpstream,
  runWithRetries,
  transientRetryPlan,
  withRateWaited,
  type RateWaited,
  type RetryBudget,
} from "./policy/retry.ts";
export {
  accountFailure,
  accountSpentError,
  coolingError,
  settlement,
  spentError,
  type Settlement,
  upstreamStatusError,
} from "./policy/status.ts";
export { keepUpstreamTruth } from "./policy/failure.ts";
