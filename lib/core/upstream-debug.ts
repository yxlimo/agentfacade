// lib/core/upstream-debug.ts — what we sent upstream, and what it answered.
//
// Debug capture for upstream troubleshooting, shared by every simulated client
// instead of living in one of them. Two shapes:
//
//   logUpstreamRequest(label, payload)   the request body we sent (one JSON line)
//   watchUpstreamAnswer(label)           the response bytes, head and tail only
//
// Off by default: this records the user's whole conversation and the upstream's
// raw answer, so it only exists while someone is chasing an upstream refusal.
//
//   FACADE_DEBUG_UPSTREAM=1              turn it on
//   FACADE_DEBUG_UPSTREAM_FILE=<name>    write to <dataDir>/<name> instead of
//                                        the console, then stop at 8 MiB
//
// The file name must be a bare name: the content is the user's conversation, so
// a stray path in an env var must never redirect it into the repo or $HOME.
// Anything with a directory component is refused loudly and the text goes to
// the console instead.
//
// The file stops growing at the cap rather than rotating: this is a one-shot
// recording for a single incident, and truncating the front would drop the
// system prompt, which is usually the interesting part.

import fs from "node:fs";
import path from "node:path";
import { log } from "./log.ts";
import { dataDir } from "./paths.ts";

/** Cap for the debug file: it holds the user's whole conversation. */
const DEBUG_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** How much of the console line survives: an upstream HTML error page is huge. */
const CONSOLE_MAX_CHARS = 4000;

/** Default response window: the head explains the shape, the tail explains the failure. */
const DEFAULT_HEAD_BYTES = 2000;
const DEFAULT_TAIL_BYTES = 8000;

/** Is debug capture on right now. */
export function upstreamDebugEnabled(): boolean {
  return process.env.FACADE_DEBUG_UPSTREAM === "1";
}

/**
 * Record the body sent upstream.
 *
 * Serialisation failures are reported, never thrown: a debug hook must not be
 * the reason a real request dies.
 */
export function logUpstreamRequest(label: string, payload: unknown): void {
  const prefix = `[DEBUG] ${label} 上游请求`;
  if (!upstreamDebugEnabled()) return;
  let text: string;
  try {
    text = JSON.stringify(payload) ?? "";
  } catch {
    log.info(`${prefix}：（记不下来）`);
    return;
  }
  if (!text) {
    log.info(`${prefix}：（记不下来）`);
    return;
  }
  // The label goes into the file too: when several clients write into the same
  // file, an untagged JSON line says nothing about who sent it
  writeDebugText(prefix, `${prefix}：${text}\n`);
}

export interface UpstreamAnswerWatcher {
  /** Feed the next chunk of the upstream response body. */
  push(bytes: Uint8Array): void;
  /** Write total + head + tail once; later calls do nothing. */
  flush(reason: string): void;
}

/**
 * One shared no-op for the disabled case: returning the same frozen object
 * means a stream that is not being debugged allocates nothing at all.
 */
const NOOP_WATCHER: UpstreamAnswerWatcher = Object.freeze({
  push: () => {},
  flush: () => {},
});

/**
 * Watch a response body: keep the first and the last bytes, count the rest.
 *
 * Only the head and the tail are kept — a whole response can be megabytes, and
 * the middle of a JSON body says much less than its edges. The total is kept so
 * the log says whether the stream was cut short.
 */
export function watchUpstreamAnswer(
  label: string,
  opts: { headBytes?: number; tailBytes?: number } = {},
): UpstreamAnswerWatcher {
  if (!upstreamDebugEnabled()) return NOOP_WATCHER;

  const headCap = Math.max(0, opts.headBytes ?? DEFAULT_HEAD_BYTES);
  const tailCap = Math.max(0, opts.tailBytes ?? DEFAULT_TAIL_BYTES);
  const head = new Uint8Array(headCap);
  const tail = new Uint8Array(tailCap);
  let headLen = 0;
  let tailLen = 0;
  // Oldest byte once the tail ring is full
  let tailStart = 0;
  let total = 0;
  let flushed = false;

  return {
    push(bytes: Uint8Array): void {
      if (bytes.length === 0) return;
      total += bytes.length;

      if (headLen < headCap) {
        const take = Math.min(headCap - headLen, bytes.length);
        head.set(bytes.subarray(0, take), headLen);
        headLen += take;
      }

      // A ring, not a growing array: the tail is a fixed window over an
      // unbounded stream, so nothing may grow with the body size
      for (let i = 0; i < bytes.length && tailCap > 0; i++) {
        if (tailLen < tailCap) {
          tail[(tailStart + tailLen) % tailCap] = bytes[i]!;
          tailLen++;
        } else {
          tail[tailStart] = bytes[i]!;
          tailStart = (tailStart + 1) % tailCap;
        }
      }
    },

    flush(reason: string): void {
      if (flushed) return;
      flushed = true;
      const headText = decode(head, 0, headLen);
      const tailText = tailLen < tailCap ? decode(tail, 0, tailLen) : decodeWrapped(tail, tailStart, tailLen);
      const text =
        `[DEBUG] ${label} 上游响应（${reason}）：共 ${total} 字节\n` +
        `--- 头 ${headLen} 字节 ---\n${headText}\n` +
        `--- 尾 ${tailLen} 字节 ---\n${tailText}`;
      writeDebugText(`[DEBUG] ${label} 上游响应`, text);
    },
  };
}

function decode(buf: Uint8Array, from: number, len: number): string {
  return Buffer.from(buf.subarray(from, from + len)).toString("utf8");
}

/** A wrapped ring is two runs; join them in stream order. */
function decodeWrapped(buf: Uint8Array, start: number, len: number): string {
  return Buffer.concat([Buffer.from(buf.subarray(start)), Buffer.from(buf.subarray(0, start))]).toString("utf8");
}

/**
 * Land the text: the debug file when one is configured, the console otherwise.
 *
 * `record` is written verbatim — one line for a request, several for a response
 * — and already carries its label, so a file shared by several clients stays
 * readable. `prefix` is only for the messages this function itself says.
 */
function writeDebugText(prefix: string, record: string): void {
  const file = debugFileInDataDir(prefix);
  if (file) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).size >= DEBUG_FILE_MAX_BYTES) {
        log.info(`${prefix}：（调试文件已到上限，不写了：${file}）`);
        return;
      }
      fs.appendFileSync(file, record);
    } catch {
      log.info(`${prefix}：（写不进调试文件）`);
    }
    return;
  }
  log.info(record.slice(0, CONSOLE_MAX_CHARS).trimEnd());
}

/**
 * The debug file inside the data directory.
 *
 * The env var names a file, not a path. A value that carries a directory is not
 * silently reduced to its basename: that would look like it went to /tmp while
 * it actually landed in the data dir (and could overwrite a file already there),
 * so it is refused with one line and the text goes to the console.
 */
function debugFileInDataDir(prefix: string): string | null {
  const raw = (process.env.FACADE_DEBUG_UPSTREAM_FILE ?? "").trim();
  if (!raw) return null;
  if (raw !== path.basename(raw)) {
    log.info(`${prefix}：（调试文件只认文件名，不认路径 —— 这次只打控制台）`);
    return null;
  }
  if (raw === "." || raw === "..") return null;
  const dir = dataDir();
  const file = path.join(dir, raw);
  const rel = path.relative(dir, file);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return file;
}
