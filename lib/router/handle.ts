// lib/router/handle.ts — the request itself: where it goes, how it is written
// back, and what is recorded about it.
//
// Two shapes of request arrive here. The root route names a published model and
// the database says which targets serve it (handleAggregate); the prefixed route
// names the platform in the path and the model is the real one (handle). Both
// end at callUpstream, which hands the request to the adapter of the platform's
// kind.
//
// The answer is written to the client as the adapter delivers it, so once it has
// started there is nothing left to fall back to: a failure after that point ends
// the response instead of trying the next target.

export { handle } from "./handle/entry.ts";
export { isAllThinking, effectiveMaxTokens, budgetUsed, emptyAnswerDetail } from "./handle/limits.ts";
