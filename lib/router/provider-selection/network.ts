// lib/router/provider-selection/network.ts — the cause chain behind a network failure
//
// The outer error only ever says fetch failed, so the reason lives one step
// down; the words it produces are the failure kinds (failure.ts)

import type { UpstreamFailureKind } from "./failure.ts";

/**
 * undici gives up on a quiet upstream: no headers, or no body for a while.
 *
 * The socket was fine and then stopped answering, so this is "the upstream is
 * too slow", not "the upstream could not be reached". The two lead to
 * different handling, so they must not share a word.
 */
const NETWORK_TIMEOUT_CODES = new Set(["UND_ERR_BODY_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);
const NETWORK_TIMEOUT_NAMES = new Set([
  "BodyTimeoutError",
  "HeadersTimeoutError",
  "TimeoutError",
  "AbortError",
]);

/**
 * The codes that mean the host cannot be reached at all — not now, not later.
 *
 * `ENOTFOUND` is the one that matters: the name is not in the DNS, so every
 * attempt fails the same way until someone fixes the address or the DNS.
 * `EAI_FAIL` is the resolver saying the same thing in another dialect,
 * `ERR_INVALID_URL` is an address that cannot even be parsed, and `ENOTSUP`
 * is the address family this machine cannot use.
 */
const NETWORK_UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_FAIL", "ERR_INVALID_URL", "ENOTSUP"]);

/** The codes that mean the connection broke: worth another try on the same account. */
const NETWORK_CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * The cause chain can hold anyone's error, so nothing on a link is known up front
 */
interface CauseStep {
  code?: unknown;
  name?: unknown;
  message?: unknown;
  cause?: unknown;
}

/**
 * The network failure behind an error, if that is what it is.
 *
 * A connection that failed, a socket that hung up, a timeout that ran out —
 * none of them is the request's fault, and the next account may well reach
 * the upstream.
 *
 * The timeout is checked first: undici's own body/headers timeouts carry a
 * code in the `UND_ERR_*` family like the connection ones do, and they are one
 * step down the chain (undici throws `TypeError: terminated` and puts its own
 * error in the cause). Its default body timeout is five minutes, so a stream
 * that goes quiet ends up here — as "timeout", never as "connection".
 *
 * The whole chain is read before anything is decided, because the outermost
 * error is usually undici's own words and nothing else: `TypeError: fetch
 * failed` says nothing about why. Deciding on it (as this used to) turned a
 * name that does not resolve into an ordinary broken connection — the same
 * account was then retried every 2.7s until the attempt budget ran out
 * (2026-11-10: one upstream host in its region had gone NXDOMAIN, one request
 * made 67 attempts and hung the client for 180s).
 *
 * The three are asked in this order, and the order is the point:
 *
 *   1. timeout      — the socket was fine and then went quiet
 *   2. unreachable  — the name is not in the DNS; nothing will fix it by waiting
 *   3. connection   — the connection broke, which one more try often fixes
 *
 * "unreachable" outranks "connection": when one link in the chain says the
 * host does not resolve, waiting will not change it.
 */
export function networkReason(error: unknown): UpstreamFailureKind | null {
  const seen = new Set<unknown>();
  const codes: string[] = [];
  const names: string[] = [];
  const messages: string[] = [];
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    const step = current as CauseStep;
    seen.add(current);
    codes.push(String(step.code ?? ""));
    names.push(String(step.name ?? ""));
    messages.push(String(step.message ?? "").toLowerCase());
    current = step.cause;
  }
  if (codes.some((code) => NETWORK_TIMEOUT_CODES.has(code)) || names.some((name) => NETWORK_TIMEOUT_NAMES.has(name))) {
    return "timeout";
  }
  if (codes.some((code) => NETWORK_UNREACHABLE_CODES.has(code))) return "unreachable";
  if (codes.some((code) => NETWORK_CONNECTION_CODES.has(code))) return "connection";
  // A `fetch failed` with nothing under it is still a broken connection: that
  // is all anyone can say about it.
  if (messages.some((message) => message.includes("fetch failed") || message.includes("socket hang up"))) {
    return "connection";
  }
  return null;
}

/**
 * The network failure in its own words: the step of the chain that carries a
 * code, or the last thing said when none of them does.
 *
 * The outer error only ever says `fetch failed`, so the reason lives one step
 * down. Whoever tells the client what happened needs that step — and only that
 * step: `fetch failed` is the one sentence the client must not be handed.
 */
export function networkDetailOf(error: unknown): string {
  const seen = new Set<unknown>();
  let withCode = "";
  let last = "";
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    const step = current as CauseStep;
    seen.add(current);
    const code = String(step.code ?? "");
    const message = String(step.message ?? "");
    const said = [code, message].filter(Boolean).join(" ");
    if (said) last = said;
    if (code && said) withCode = said;
    current = step.cause;
  }
  return withCode || last;
}
