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
//                                        the console, then roll over at a cap
//   FACADE_DEBUG_UPSTREAM_MAX_BYTES=n    cap in bytes, default 8 MiB
//   FACADE_DEBUG_UPSTREAM_MAX_FILES=n    how many files to keep, default 30
//
// The file name must be a bare name: the content is the user's conversation, so
// a stray path in an env var must never redirect it into the repo or $HOME.
// Anything with a directory component is refused loudly and the text goes to
// the console instead.
//
// A single upstream request body runs to hundreds of kilobytes, so a cap that
// only stops appending loses the record that mattered — the timeout that came
// after twenty requests. Instead the file rolls over: the current file always
// holds the newest window, older windows sit in <name>.1 … <name>.<maxFiles-1>
// and the oldest is deleted. Truncating the front instead would split a record
// in half and drop the system prompt, which is usually the interesting part.
//
// winston's File transport is deliberately not used for this: measured on
// 3.19.0 a burst of writes does not rotate at the cap at all (one rotation per
// burst, then it stops), and a record written before the transport's first open
// that already crosses the cap is dropped along with its buffered siblings.

import fs from "node:fs";
import path from "node:path";
import { log } from "./log.ts";
import { dataDir } from "./paths.ts";

/** Default cap for the debug file: it holds the user's whole conversation. */
const DEBUG_FILE_DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** How many files a full debug file is allowed to occupy, newest first. */
const DEBUG_FILE_DEFAULT_MAX_FILES = 30;

/**
 * Resolved value per env var, keyed by the raw value it came from.
 *
 * The parsed value is cached so a bad value is warned about once rather than on
 * every record, while still honouring a changed env var (tests and
 * long-running replicas both flip it).
 */
const envIntCache = new Map<string, { raw: string | undefined; value: number }>();

/**
 * Read a positive-integer env var.
 *
 * Only a bare decimal count is accepted. Anything else falls back to the
 * default with a warning instead of being coerced: NaN or 0 would mean the file
 * accepts nothing, which looks exactly like debug capture being broken.
 */
function debugPositiveInt(prefix: string, name: string, fallback: number, fallbackLabel: string): number {
  const raw = process.env[name];
  const cached = envIntCache.get(name);
  if (cached && cached.raw === raw) return cached.value;
  const trimmed = raw?.trim() ?? "";
  const parsed = Number(trimmed);
  const valid = raw !== undefined && /^\d+$/.test(trimmed) && Number.isSafeInteger(parsed) && parsed > 0;
  if (raw !== undefined && !valid) {
    log.warn(`${prefix}：（${name} 不是正整数，用默认 ${fallbackLabel}：${JSON.stringify(raw)}）`);
  }
  const value = valid ? parsed : fallback;
  envIntCache.set(name, { raw, value });
  return value;
}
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
      // Taken on entry, not when the watcher was made: a silent stream is flushed
      // minutes after its request, and this instant is the only thing that links
      // the answer back to the body that produced it
      const at = Date.now();
      flushed = true;
      const headText = decode(head, 0, headLen);
      const tailText = tailLen < tailCap ? decode(tail, 0, tailLen) : decodeWrapped(tail, tailStart, tailLen);
      const text =
        `[DEBUG] ${label} 上游响应（${reason}）：共 ${total} 字节\n` +
        `--- 头 ${headLen} 字节 ---\n${headText}\n` +
        `--- 尾 ${tailLen} 字节 ---\n${tailText}`;
      writeDebugText(`[DEBUG] ${label} 上游响应`, text, at);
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
 * The marker every record opens with. The console sink prints exactly this; the
 * file sink follows it with a timestamp.
 */
const DEBUG_MARKER = "[DEBUG] ";

/**
 * The record as it lands in the file: one ISO 8601 timestamp after the marker.
 *
 * Why the time: several sessions append to the same file, so the lines arrive
 * interleaved and a response can only be paired with the request that produced
 * it by its instant — a stream that went silent is flushed 240s after its
 * request, and `flush time - 240s` is the only way back to that body.
 *
 * The console stays as it was: `podman logs | grep '[ZCODE]'` and every other
 * grep over the live log would break on an extra column.
 */
function stampedRecord(record: string, at: number): string {
  const stamp = `${DEBUG_MARKER}${new Date(at).toISOString()} `;
  return record.startsWith(DEBUG_MARKER) ? stamp + record.slice(DEBUG_MARKER.length) : stamp + record;
}

/**
 * Land the text: the debug file when one is configured, the console otherwise.
 *
 * `record` is written as one record — one line for a request, several for a
 * response — and already carries its label, so a file shared by several clients
 * stays readable. `prefix` is only for the messages this function itself says.
 * `at` is when this record was produced; the caller passes it only when "now" is
 * wrong, as for a response whose flush moment matters.
 */
function writeDebugText(prefix: string, record: string, at = Date.now()): void {
  const file = debugFileInDataDir(prefix);
  if (file) {
    try {
      const cap = debugPositiveInt(prefix, "FACADE_DEBUG_UPSTREAM_MAX_BYTES", DEBUG_FILE_DEFAULT_MAX_BYTES, "8 MiB");
      const maxFiles = debugPositiveInt(prefix, "FACADE_DEBUG_UPSTREAM_MAX_FILES", DEBUG_FILE_DEFAULT_MAX_FILES, "30");
      const existing = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const stamped = stampedRecord(record, at);
      const incoming = Buffer.byteLength(stamped);
      // Decide before writing, so one record never straddles two files. The
      // `existing > 0` guard is what keeps an oversized record from rotating
      // itself away: it goes into an empty file whole, and the write after it
      // is the one that rolls the file over.
      if (existing > 0 && existing + incoming > cap) {
        rotateDebugFile(file, maxFiles);
      }
      fs.appendFileSync(file, stamped);
    } catch {
      log.info(`${prefix}：（写不进调试文件）`);
    }
    return;
  }
  log.info(record.slice(0, CONSOLE_MAX_CHARS).trimEnd());
}

/**
 * Roll the window over: <name> -> <name>.1, .1 -> .2, … and drop the oldest.
 *
 * A ring of files rather than one generation, so a long debugging session keeps
 * the last `maxFiles` windows instead of only the newest. `maxFiles` counts the
 * current file too, so 1 means "no history": the old window is deleted.
 */
function rotateDebugFile(file: string, maxFiles: number): void {
  const generations = maxFiles - 1;
  if (generations <= 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.rmSync(`${file}.${generations}`, { force: true });
  for (let i = generations - 1; i >= 1; i--) {
    const from = `${file}.${i}`;
    if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i + 1}`);
  }
  fs.renameSync(file, `${file}.1`);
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
