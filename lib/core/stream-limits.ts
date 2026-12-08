// lib/core/stream-limits.ts — the ceiling on the two stream gates, and why the
// layer below has to be looser.
//
// Two gates end a quiet upstream, and they must be ordered:
//
//   ours      lib/upstream/forward/index.ts     the idle / first-frame limits
//   undici    the fetch layer           bodyTimeout (default: 300s)
//
// They are the same thing at two levels. If the lower one is stricter, it
// fires first: the client gets Node's `terminated` instead of our sentence,
// our limit setting does nothing, and the log shows a transport error rather
// than "the upstream went quiet". Production had exactly that: idle 360s
// against undici's 300s.
//
// So the lower one is derived from the upper one. There is no second magic
// number to keep in sync: FETCH_BODY_TIMEOUT_MS (lib/core/fetch-dispatcher.ts)
// is STREAM_LIMIT_MAX_MS times 1.5, and the invariant "bodyTimeout is strictly
// greater than STREAM_LIMIT_MAX_MS" is asserted in test/upstream/forward/stream-limits.ts.
//
// The number lives here rather than next to the gates for the same reason the
// gates read it: three layers need it — the gates themselves (router), the
// panel's write path (admin), and the fetch layer (core) — and only one of
// those may be reached from the others.

/**
 * The largest value either gate may take (milliseconds).
 *
 * It is deliberately below the fetch layer's body timeout (which is derived
 * from this number): see lib/core/fetch-dispatcher.ts.
 */
export const STREAM_LIMIT_MAX_MS = 600_000;
