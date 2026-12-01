// lib/router/provider-selection/select.ts — which account of an upstream takes a request
//
// single and fallback are the shared package (lib/router/selection.ts).
// expiry_first is a single with a different order: the account whose balance
// runs out first takes the request, and when the platform says it has no credit,
// the next account by a fresh balance scan takes over. Any platform may pick it —
// the order comes from the quota plugin numbers (lib/router/balance-order.ts),
// not from any particular vendor
//
// expiry_first moves on only when the platform says "no money left": that is a
// different question from "this account cannot serve it right now", and only the
// former justifies spending the credit of another account

import { select } from "../selection.ts";
import { AuthError } from "../../account/credential.ts";
import type { ProviderPolicy } from "../../platform/providers.ts";
import type { ProviderCandidate } from "./candidates.ts";

/** How the upstream side picks an account. */
export interface ProviderSelectionOptions<T> {
  /** The failures the next account could serve instead. */
  degradable?: (error: unknown) => boolean;
  /**
   * The hook of expiry_first: this failure means "this account has no money
   * left", so the scan runs again and the next account takes the request.
   */
  insufficient?: (error: unknown) => boolean;
  /** After every attempt. */
  onAttempt?: (candidate: ProviderCandidate<T>, error: unknown | null) => void;
  /** When every candidate is used up. */
  failure?: (lastError: unknown, tried: string[]) => Error;
  /**
   * expiry_first: where the next account comes from.
   *
   * The policy re-orders the accounts by their balances, so which one is next
   * is only known after a fresh scan. This asks for it.
   */
  next?: () => Promise<ProviderCandidate<T> | null>;
  /**
   * The hook of expiry_first: the account said it has no money left.
   *
   * The caller puts that account aside, scans the balances again and pins
   * another one; then the next attempt goes to that one.
   */
  onMissingBalance?: (error: unknown) => Promise<void>;
}

export async function selectProvider<T>(
  policy: ProviderPolicy,
  candidates: ProviderCandidate<T>[],
  options?: ProviderSelectionOptions<T>,
): Promise<T> {
  // The policies are spelled out: a policy that is not in the list is a
  // mistake, and a mistake must not turn into a quiet fallback.
  if (policy !== "single" && policy !== "fallback" && policy !== "expiry_first") {
    throw new AuthError(
      "unknown provider policy",
      `没有这个生效策略：${String(policy)}。只能选 single、fallback、expiry_first。`,
      500,
    );
  }
  if (policy === "single") {
    return select<T>({
      strategy: "single",
      candidates,
      onAttempt: options?.onAttempt,
      failure: options?.failure,
    });
  }
  if (policy === "expiry_first") {
    // expiry_first is a single with a hook: the account whose balance runs
    // out first takes the request, and when it says it has no money left the
    // hook switches to the next one. It is not a plain single — an account
    // with no credit must not fail the request while another one still has
    // some.
    const insufficient = options?.insufficient ?? options?.degradable ?? (() => false);
    const next = options?.next;
    const tried: string[] = [];
    let lastError: unknown;
    for (;;) {
      const candidate = next
        ? await next()
        : candidates.find((c) => !tried.includes(c.id)) ?? null;
      if (!candidate) break;
      // A candidate that was already tried does not get a second turn: the
      // hook has to pin another one.
      if (tried.includes(candidate.id)) break;
      tried.push(candidate.id);
      try {
        const value = await candidate.run();
        options?.onAttempt?.(candidate, null);
        return value;
      } catch (e) {
        options?.onAttempt?.(candidate, e);
        lastError = e;
        // Only "no money left" moves on: anything else is either a wrong
        // request (another account would answer the same way) or an account
        // that can serve it right now.
        if (!insufficient(e)) throw e;
        // The hook: the account is put aside, the balances are scanned again
        // and another one is pinned.
        await options?.onMissingBalance?.(e);
      }
    }
    throw options?.failure
      ? options.failure(lastError, tried)
      : (lastError instanceof Error
          ? lastError
          : new AuthError("no account left", "没有可用的账号了。", 503));
  }
  return select<T>({
    strategy: "fallback",
    candidates,
    degradable: options?.degradable,
    onAttempt: options?.onAttempt,
    failure: options?.failure,
  });
}
