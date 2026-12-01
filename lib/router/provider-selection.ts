// lib/router/provider-selection.ts — an upstream's own policy.
//
// The root route decides which upstream serves a published model; the upstream
// then decides which of its accounts pays for the request. The two policies are
// independent, and this file is the upstream's side of it.
//
// The work lives under this directory: candidates (the accounts and their
// order), select (which account takes the request), failure (what a failure
// means) and network (the cause chain behind a network failure). The names
// below are the whole surface — callers import them from here.

export { byOrder, type ProviderCandidate } from "./provider-selection/candidates.ts";
export { selectProvider, type ProviderSelectionOptions } from "./provider-selection/select.ts";
export {
  CALLER_RESEND_BY_KIND,
  classifyUpstreamError,
  describeUpstreamError,
  FAILURE_KINDS,
  isDegradableUpstreamError,
  isNoBalanceFailure,
  isSameUpstreamResend,
  networkDetailOf,
  type UpstreamFailure,
  type UpstreamFailureKind,
} from "./provider-selection/failure.ts";

/** The policy of an upstream: which of its accounts takes a request. */
export type { ProviderPolicy } from "../platform/providers.ts";
