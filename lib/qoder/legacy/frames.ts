// lib/qoder/legacy/frames.ts — the private SSE format, unwrapped into plain
// OpenAI chunks.

import type { Json } from "../../core/json.ts";

/**
 * One frame of the legacy stream, already unwrapped to a plain OpenAI chunk.
 */
export interface LegacyFrame {
  /** The OpenAI chunk, or undefined for a frame that carried no completion. */
  chunk?: Json;
  /** Set when the frame reported an error. */
  error?: {
    code?: string;
    message?: string;
    status?: number;
    /**
     * 上游这一帧自己的正文，原样（没有就空）。
     *
     * 帧里的那个状态是上游对这条请求的答复状态，所以正文要跟着它一起留给
     * 路由：重试用尽之后客户端读的是这份正文（见 lib/route/upstream-status.ts 的
     * withUpstreamAnswer）。少了它，客户端只能看到网关编的那一句。
     */
    text?: string;
  };
}

/**
 * Unwrap the private SSE format into plain OpenAI chunks.
 *
 * A frame is `data:{"headers":…,"body":"<json>"}`; the inner JSON is the chunk.
 * Errors come as their own frame with a `code` and a `message`.
 */
export async function* readLegacyFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<LegacyFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let outer: Json;
        try {
          outer = JSON.parse(payload);
        } catch {
          continue;
        }
        // The wrapper carries the upstream status alongside the payload, so a
        // status of 200 is the normal case, not a failure. When the status says
        // something went wrong, the reason is inside the body.
        const status = outer.statusCodeValue ?? (typeof outer.statusCode === "number" ? outer.statusCode : undefined);
        if (outer.code || (typeof status === "number" && status >= 400)) {
          let detail: Json = outer;
          if (typeof outer.body === "string") {
            try {
              detail = JSON.parse(outer.body);
            } catch {
              /* keep the wrapper */
            }
          }
          yield {
            error: {
              code: detail.code ?? outer.code,
              message: detail.message ?? outer.message,
              status,
              // 上游自己的正文：信封里的 body（它就是那张错误信封），没有就用
              // 这一帧的原样字节。重建的正文不算（客户端要看到上游的原话）。
              text: typeof outer.body === "string" ? outer.body : payload,
            },
          };
          continue;
        }
        let inner = outer.body;
        if (typeof inner === "string") {
          try {
            inner = JSON.parse(inner);
          } catch {
            continue;
          }
        }
        if (inner && typeof inner === "object") {
          if (inner.error) {
            yield { error: { code: inner.error.code ?? inner.error.type, message: inner.error.message } };
            continue;
          }
          yield { chunk: inner };
        }
      }
    }
  } finally {
    // 取消，不只是放开锁：调用方（客户端走了）不再要这条流时，上游还在吐字
    // （还在计费），账号还占着。取消掉它，源头才停。
    try {
      await reader.cancel();
    } catch {
      /* 已经结束了 */
    }
    reader.releaseLock();
  }
}
