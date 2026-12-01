import type { Json } from "../../core/json.ts";
import { jsonAt, jsonObjectOf, type JsonValue } from "../../dialect/json-value.ts";
import type { Usage } from "../../dialect/cache.ts";
import { parseLooseJson, SSE_DONE } from "../../core/sse-stream.ts";
import { isBusinessErrorEnvelope } from "../../route/upstream-status.ts";
import type { AnswerFinish, AnswerSegments, UpstreamDialect } from "./context.ts";

/**
 * 这块字节是不是**只有心跳**。
 *
 * SSE 的心跳是一条注释行（`: ping`），有些上游还会偶尔吐一个零长度的块 ——
 * 两者都不是「答复开始说话了」。这个区分很要紧：第一帧的额度是按「从开始等到
 * 现在」算的死线（见 withStreamIdle），心跳如果也算一帧，死线就会被一次次提前
 * 换成中途那个短窗口 —— 一条「先发心跳、再慢慢想两百秒」的流就被砍在中途了。
 *
 * 零长度的块同样不算：它连一行都没有。
 */
export function isHeartbeatOnly(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return true;
  const text = new TextDecoder().decode(bytes);
  return !text.split("\n").some((line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith(":");
  });
}

/**
 * 这一块字节里有没有「真的产出」：正文、思考、收全的工具参数。
 *
 * 心跳、空 delta、role-only 的块都没有 —— 它们说明连接还在，不说明答复在往前走。
 * 判据复用提交点那一套（`ToolCallTracker.observe`），所以「什么算内容」只有一份。
 *
 * 半帧（一条 SSE 还没拼全、JSON 解析不出来）保守地算有进度：宁可多等一秒，
 * 也不要因为拆包把一条正常的流砍掉。
 */
export function chunkIsProgress(bytes: Uint8Array, tracker: ToolCallTracker | null): boolean {
  if (!tracker) return bytes.length > 0;
  if (bytes.length === 0) return false;
  const text = new TextDecoder().decode(bytes);
  for (const raw of text.split(/\r?\n\r?\n/)) {
    const data = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5))
      .join("\n")
      .trim();
    if (!data || data === SSE_DONE) continue;
    let json: Json;
    try {
      json = parseLooseJson(data);
    } catch {
      return true;
    }
    // 工具帧（开局帧、参数碎片）都算上游在说话：它们是字节，也照原样发给了客户端。
    // 把参数碎片当成静默，量到的就成了整段工具调用的总时长，一条慢慢吐参数的长
    // 工具调用会被这条通用窗口砍掉。
    if (tracker.observe(json) || tracker.toolFrame) return true;
  }
  return false;
}

/**
 * Watch the chunks for the upstream's finish reason.
 *
 * A client that asked for a handful of tokens gets a handful of tokens and an
 * upstream that says it stopped there. That is what the client asked for, but
 * from the outside it looks like a broken answer, so the reason is handed to
 * whoever wants to say so in the log.
 */
export async function* watchFinish(
  chunks: AsyncIterable<Json>,
  onFinish?: (finish: AnswerFinish) => void,
  onUsage?: (usage: Usage) => void,
): AsyncGenerator<Json> {
  const counts: AnswerSegments = { content: 0, thinking: 0, tool: 0 };
  let reason: string | undefined;
  for await (const chunk of chunks) {
    countOpenAISegments(chunk, counts);
    const found = chunk?.choices?.[0]?.finish_reason;
    if (found) reason = String(found);
    if (chunk?.usage && onUsage) onUsage(chunk.usage);
    yield chunk;
  }
  if (onFinish && (reason || counts.content + counts.thinking + counts.tool > 0)) {
    onFinish({ reason: reason ?? "未给", ...counts });
  }
}



export function countOpenAISegments(chunk: Json, counts: AnswerSegments): void {
  const delta = (chunk as { choices?: Array<{ delta?: Json }> })?.choices?.[0]?.delta;
  if (!delta || typeof delta !== "object") return;
  const d = delta as Json;
  if ("content" in d && d.content) counts.content++;
  if (("reasoning_content" in d && d.reasoning_content) || ("reasoning" in d && d.reasoning)) counts.thinking++;
  if ("tool_calls" in d && d.tool_calls) counts.tool++;
}

/* ---------------- 「第一块内容」这道闸 ---------------- */

/** 一个值是不是「非空的内容」：字符串要非空，数组要非空。 */
function isNonEmptyContent(value: unknown): boolean {
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

/**
 * 一段参数是不是一个完整的 JSON 值。
 *
 * 工具调用的参数是一段 JSON 文本，上游分片送过来。只有拼完整了客户端才能执行：
 * 半截 JSON 客户端既跑不了也补不上 —— 所以「参数收全了」之前，这一帧不算内容。
 */
function isCompleteJsonArgs(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * 工具调用的参数按 index 累积。
 *
 * 上游给每个工具调用一个 index，参数分片都挂在它下面；没有 index 的按它在帧里
 * 出现的位置编号（0,1,2…），这样同一个调用的分片落进同一份累积。
 */
class ToolArgumentLedger {
  private readonly args = new Map<number, string>();
  private total = 0;

  /** 收下一段参数，返回这个工具调用的编号与累积后的全部参数。 */
  push(index: number, fragment: string): { key: number; merged: string } {
    const key = index;
    const merged = (this.args.get(key) ?? "") + fragment;
    this.args.set(key, merged);
    this.total += fragment.length;
    return { key, merged };
  }

  /** 累积的参数字节总数。 */
  get bytes(): number {
    return this.total;
  }
}

/**
 * 一条流里的工具调用状态。
 *
 * 判据只有一条：**参数收全了（能 JSON.parse）才算内容**。收全之前这一帧扣在内容
 * 闸里，客户端一个字节都看不到 —— 半截参数对它没有用处，提交之后也拼不回来。
 *
 * 正文与思考不缓冲：它们到了就是到了。
 */
export class ToolCallTracker {
  private readonly ledger = new ToolArgumentLedger();
  /** 参数还没收全的工具调用。 */
  private readonly pending = new Set<number>();
  private readonly dialect: UpstreamDialect;
  /** 最近一帧带的是不是工具（开局帧或参数碎片）。 */
  private toolFrameSeen = false;
  /** 最近一帧把某个工具调用的参数收全了。 */
  private toolArgsCompleted = false;
  /** 不再看工具帧了（参数超了上限：此后不再扣，也不再按工具窗口计时）。 */
  private stopped = false;
  constructor(dialect: UpstreamDialect) {
    this.dialect = dialect;
  }

  /**
   * 收下一帧：这一帧是不是对用户可见的内容？
   */
  observe(json: Json): boolean {
    this.toolFrameSeen = false;
    this.toolArgsCompleted = false;
    // 不再看工具帧的时候，这一帧什么也不参与判定。
    if (this.stopped) return false;
    return this.dialect === "anthropic" ? this.observeAnthropic(json) : this.observeOpenAI(json);
  }

  /** 最近一帧带的是不是工具（开局帧或参数碎片）。 */
  get toolFrame(): boolean {
    return this.toolFrameSeen;
  }

  /** 最近一帧把工具调用的参数收全了。 */
  get toolArgsComplete(): boolean {
    return this.toolArgsCompleted;
  }

  /** 有工具调用的参数没收全吗？ */
  get inFlight(): boolean {
    return this.pending.size > 0;
  }

  /** 累积的参数字节总数。 */
  get argBytes(): number {
    return this.ledger.bytes;
  }

  /**
   * 参数超了上限：不再等它收全。
   *
   * 这时提交点已经过去，工具调用就当它结束了 —— 此后的静默归中途那个窗口，不然
   * 一条超长的参数会把请求永远吊着。
   */
  forceComplete(): void {
    this.pending.clear();
  }

  /**
   * 不再看工具帧：参数超了上限，此后不再扣住，也不再按工具窗口计时 ——
   * 静默归中途那个窗口。
   */
  stopTrackingTools(): void {
    this.stopped = true;
    this.pending.clear();
    this.toolFrameSeen = false;
  }

  private observeOpenAI(json: Json): boolean {
    const choices = jsonAt(json, "choices");
    if (!Array.isArray(choices) || choices.length === 0) return false;
    const delta = jsonObjectOf(jsonAt(choices[0] as JsonValue, "delta"));
    if (!delta) return false;
    if (isNonEmptyContent(delta.content)) return true;
    if (isNonEmptyContent(delta.reasoning_content)) return true;
    const calls = delta.tool_calls;
    if (!Array.isArray(calls)) return false;
    let content = false;
    for (const [position, call] of calls.entries()) {
      const callRecord = jsonObjectOf(call);
      const fn = callRecord ? jsonObjectOf(callRecord.function) : null;
      const name = typeof fn?.name === "string" ? fn.name : "";
      const fragment = typeof fn?.arguments === "string" ? fn.arguments : "";
      // 名字与参数都没有的条目不是工具帧（有些上游发的是别的字段）。
      if (!name && !fragment) continue;
      this.toolFrameSeen = true;
      const index = typeof callRecord?.index === "number" ? callRecord.index : position;
      const { key, merged } = this.ledger.push(index, fragment);
      if (isCompleteJsonArgs(merged)) {
        this.pending.delete(key);
        // 参数收全了：这一帧就是内容，提交点落在这一帧。
        content = true;
        this.toolArgsCompleted = true;
      } else {
        this.pending.add(key);
      }
    }
    return content;
  }

  private observeAnthropic(json: Json): boolean {
    const type = jsonAt(json, "type");
    if (type === "content_block_delta") {
      const delta = jsonObjectOf(jsonAt(json, "delta"));
      if (!delta) return false;
      if (delta.type === "text_delta") return isNonEmptyContent(delta.text);
      if (delta.type === "thinking_delta") return isNonEmptyContent(delta.thinking);
      if (delta.type !== "input_json_delta") return false;
      const fragment = typeof delta.partial_json === "string" ? delta.partial_json : "";
      this.toolFrameSeen = true;
      const { key, merged } = this.ledger.push(this.blockIndex(json), fragment);
      if (isCompleteJsonArgs(merged)) {
        this.pending.delete(key);
        this.toolArgsCompleted = true;
        return true;
      }
      this.pending.add(key);
      return false;
    }
    if (type === "content_block_start") {
      const block = jsonObjectOf(jsonAt(json, "content_block"));
      if (!block || block.type !== "tool_use") return false;
      const input = block.input;
      // 带键的 input 本身就是内容（上游一次把参数给全了）。
      if (input !== null && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length > 0) {
        this.toolArgsCompleted = true;
        return true;
      }
      // 空 input 是开局帧：参数还在后面。
      this.toolFrameSeen = true;
      this.pending.add(this.blockIndex(json));
      return false;
    }
    if (type === "content_block_stop") {
      // 块结束了：参数就是它能给的那个样子（收不全也是结束了）。
      this.pending.delete(this.blockIndex(json));
      return true;
    }
    return false;
  }

  /** 内容块的下标：没有就是 0。 */
  private blockIndex(json: Json): number {
    const index = jsonAt(json, "index");
    return typeof index === "number" ? index : 0;
  }
}



/**
 * The JSON payload in the first chunk of an answer, if there is one.
 *
 * The upstreams answer either with a plain JSON body or with SSE frames, so
 * the payload may sit behind a `data:` prefix, and the chunk may be cut in the
 * middle of it. A chunk that does not parse yields nothing: the answer is
 * then passed through and the stream reports the failure itself.
 */
export function payloadIn(text: string): JsonValue | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (!trimmed.startsWith("{")) {
    // SSE: the payload sits behind a `data:` prefix, and the frame may carry
    // an event name in front of it.
    const line = trimmed.split("\n").find((l) => l.trimStart().startsWith("data:"));
    if (line) candidate = line.trimStart().slice(5).trim();
  }
  if (!candidate.startsWith("{")) return undefined;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/**
 * Whether the first chunk is the upstream saying it failed.
 *
 * The shape is parsed, not searched for: a normal answer may carry the word
 * "error" inside a tool argument or a code snippet.
 */
export function looksLikeErrorPayload(head: string): boolean {
  const parsed = payloadIn(head);
  if (!parsed || typeof parsed !== "object") return false;
  const record = jsonObjectOf(parsed);
  if (!record) return false;
  // Anthropic dialect: { type: "error", error: {...} }
  if (record.type === "error") return true;
  // OpenAI dialect: { error: {...} }
  if (record.error && typeof record.error === "object") return true;
  if (typeof record.error === "string" && record.error.length > 0) return true;
  // Business codes: the string is the name, the number is the code. A zero
  // code means no error, so only a non-zero number counts.
  if (typeof record.errorCode === "string") return true;
  if (typeof record.errorCode === "number" && record.errorCode !== 0) return true;
  if (typeof record.error_code === "string") return true;
  if (typeof record.error_code === "number" && record.error_code !== 0) return true;
  // A top-level business code: { code: 11128, msg: "...", displayMsg: {...} }.
  // That is the shape WorkBuddy's channel check answers with (recorded in
  // test/fixtures/workbuddy-channel-check-11128.json). Without this the 200
  // path sees a body with no "error" key and calls it a good answer — the
  // client gets an empty stream and the log shows a success.
  //
  // Zero means no error (that is what the platforms answer on success), and
  // so does a body that carries an answer (choices/object): those are the
  // normal frames, not envelopes.
  if (looksLikeBusinessErrorEnvelope(record)) return true;
  return false;
}

/**
 * Is this the upstream's error envelope rather than an answer?
 *
 * An envelope has a business code that is not zero, and no answer in it.
 */
function looksLikeBusinessErrorEnvelope(parsed: unknown): boolean {
  return isBusinessErrorEnvelope(parsed);
}

/**
 * Read what is left of the answer with the reader that already holds it.
 *
 * The stream was locked by `getReader()`, so wrapping it in another Response
 * throws "Response body object should not be disturbed or locked". The body is
 * only read for one sentence, so 8KB is enough; some upstreams answer an
 * error with the whole response body.
 */
/**
 * 取消一个 reader：上游那条流就停了（还在吐字就是在计费）。
 *
 * 取消失败不算错：上游可能自己已经结束了。
 */
export async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel("the client went away");
  } catch {
    /* 已经结束了 */
  }
}

export async function drainText(reader: ReadableStreamDefaultReader<Uint8Array>, head: string): Promise<string> {
  const decoder = new TextDecoder();
  let text = head;
  try {
    while (text.length < 8192) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    /* keep what we have */
  }
  try {
    // The rest of the body is not read, so the upstream connection is closed
    // here instead of hanging on to a socket nobody reads.
    await reader.cancel();
  } catch {
    /* already closed */
  }
  try {
    reader.releaseLock();
  } catch {
    /* already closed */
  }
  return text;
}

