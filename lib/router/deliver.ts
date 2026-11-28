// lib/router/deliver.ts — how an answer reaches the client.
//
// The upstreams answer in two dialects: the OpenAI ones (Qoder, WorkBuddy,
// TokenRhythm, SenseNova, 书生·端砚, the MiniMax open platform) and the
// Anthropic ones (MiniMax Code, ZCode). The client may ask in either. So an
// answer is converted at most once, and the way it is written out — the
// headers, the frames, the error events — is the same for every upstream.

export type { Dialect, UpstreamDialect, AnswerSegments, AnswerFinish } from "./deliver/context.ts";
export { ClientGoneError } from "./deliver/context.ts";

export { STREAM_FIRST_FRAME_DEFAULT_MS, STREAM_IDLE_DEFAULT_MS } from "./deliver/idle.ts";
export type { StreamPhase } from "./deliver/idle.ts";
export { StreamIdleError, withStreamIdle, withIteratorIdle, peekStream } from "./deliver/idle.ts";

export { errorFromUpstreamPayload, clientMessageOf, withRetryAfter, markTerminalError, sendError } from "./deliver/failure.ts";

export { repairMessageStart } from "./deliver/repair.ts";

export { deliverJson, deliverOpenAIStream, deliverAnthropicStream, deliverOpenAIChunks } from "./deliver/flow.ts";
