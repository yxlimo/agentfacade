// test/core/upstream-debug.ts — 排查上游用的调试抓取：开关、落点、窗口。
//
//   node --experimental-strip-types test/core/upstream-debug.ts
//
// 这份能力记的是**用户的完整对话**与上游正文，所以钉住三件事：
//
//   * 开关没开时什么都不记（也不分配缓冲 —— 关着的时候每个流都要付这笔钱，
//     代价是每次请求都在付）；
//   * 文件只能落在数据目录里，带目录的环境变量不被"顺手取个文件名"；
//   * 响应只留头尾，总数要准，一条流只记一次。
//
// 全部离线：只写 FACADE_DATA_DIR 指的临时目录。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  logUpstreamRequest,
  upstreamDebugEnabled,
  watchUpstreamAnswer,
} from "../../lib/core/upstream-debug.ts";
import { check, finish, section } from "../shared/harness.ts";
import { captureLog } from "../shared/log-capture.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-debug-"));
process.env.FACADE_DATA_DIR = tmp;

/** 数据目录里现在有哪些文件：判"没写文件"要的是目录本身空着。 */
function filesInDataDir(): string[] {
  return fs.readdirSync(tmp).sort();
}

function readFile(name: string): string {
  const file = path.join(tmp, name);
  // 文件没写出来时让断言红，而不是让测试崩在 ENOENT 上：崩了就说不出是哪一条坏了
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

/** 数一个子串出现了几次。 */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function clearEnv(): void {
  delete process.env.FACADE_DEBUG_UPSTREAM;
  delete process.env.FACADE_DEBUG_UPSTREAM_FILE;
}

/* ------------------------------------------------------------------ *
 * 关着的时候
 * ------------------------------------------------------------------ */
section("开关关着：请求与响应都不落任何东西");

clearEnv();
{
  const capture = captureLog();
  logUpstreamRequest("QODER", { messages: [{ role: "user", content: "不要记" }] });
  const watcher = watchUpstreamAnswer("QODER");
  watcher.push(Buffer.from("不记的正文"));
  watcher.flush("结束");
  capture.restore();

  check("未开启时不落文件", filesInDataDir().length === 0, `数据目录里还有：${filesInDataDir().join(",")}`);
  check("未开启时不打日志", capture.all.length === 0, capture.all.join(" | "));
  // 共用同一个空操作对象：关着的时候不该按流分配缓冲
  check(
    "未开启时不分配缓冲（返回同一个空操作）",
    watchUpstreamAnswer("A") === watchUpstreamAnswer("B"),
  );
  check("未开启时 upstreamDebugEnabled() 为假", upstreamDebugEnabled() === false);
}

/* ------------------------------------------------------------------ *
 * 开了，写进数据目录里的那个文件
 * ------------------------------------------------------------------ */
section("开了：FACADE_DEBUG_UPSTREAM_FILE=纯文件名 → 写进数据目录");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "debug-request.log";
{
  const capture = captureLog();
  logUpstreamRequest("QODER", { model: "coder", messages: [{ content: "完整对话" }] });
  capture.restore();

  const file = path.join(tmp, "debug-request.log");
  check("文件写在数据目录里", fs.existsSync(file));
  const text = fs.existsSync(file) ? readFile("debug-request.log") : "";
  check("内容带 label", text.includes("[DEBUG] QODER 上游请求"));
  check("内容是请求体本身", text.includes("完整对话"));
  check("写文件时不再打控制台", capture.all.length === 0, capture.all.join(" | "));
}

/* ------------------------------------------------------------------ *
 * 只认纯文件名
 * ------------------------------------------------------------------ */
section("只认纯文件名：带目录的值不写到别处，但仍打控制台");

const escapePath = path.join("/tmp", `upstream-debug-escape-${process.pid}.json`);
if (fs.existsSync(escapePath)) fs.rmSync(escapePath);
process.env.FACADE_DEBUG_UPSTREAM_FILE = escapePath;
{
  const capture = captureLog();
  logUpstreamRequest("WORKBUDDY", { marker: "不该越界" });
  capture.restore();

  check("带目录的值不写到那个路径", !fs.existsSync(escapePath), escapePath);
  check("带目录时数据目录里也没多出文件", filesInDataDir().sort().join(",") === "debug-request.log");
  check(
    "带目录时报一句",
    capture.all.some((line) => line.includes("只认文件名")),
    capture.all.join(" | "),
  );
  check(
    "带目录时仍然打控制台",
    capture.all.some((line) => line.includes("不该越界")),
    capture.all.join(" | "),
  );
}

/* ------------------------------------------------------------------ *
 * 环形缓冲：头尾各留一段，总数准确
 * ------------------------------------------------------------------ */
section("响应：头尾各留一段，总数准确，中间不留");

process.env.FACADE_DEBUG_UPSTREAM_FILE = "debug-answer.log";
{
  const head = "AAAAHEAD"; // 8 字节
  const middle = "M".repeat(100);
  const tail = "ZZZZTAILEND!"; // 12 字节

  const capture = captureLog();
  const watcher = watchUpstreamAnswer("ZCODE", { headBytes: 8, tailBytes: 12 });
  watcher.push(Buffer.from(head));
  watcher.push(Buffer.from(middle));
  watcher.push(Buffer.from(tail));
  watcher.flush("流结束");
  capture.restore();

  const text = readFile("debug-answer.log");
  check("总数是全流字节数", text.includes("共 120 字节"), text.split("\n")[0]);
  check("头部保留最前 8 字节", text.includes(head), text);
  check("尾部保留最后 12 字节", text.includes(tail), text);
  check("中间那段没有被留下", !text.includes("MMM"), text.slice(0, 200));
  check("响应记录带 label", text.includes("[DEBUG] ZCODE 上游响应"));
  check("flush 打了文件就不再打控制台", capture.all.length === 0, capture.all.join(" | "));
}

/* ------------------------------------------------------------------ *
 * flush 幂等
 * ------------------------------------------------------------------ */
section("flush 幂等：重复调用只留一条");

{
  const watcher = watchUpstreamAnswer("QODER", { headBytes: 4, tailBytes: 4 });
  watcher.push(Buffer.from("abcd"));
  const capture = captureLog();
  watcher.flush("第一次");
  watcher.flush("第二次");
  watcher.flush("第三次");
  capture.restore();

  const text = readFile("debug-answer.log");
  check("只写了一条响应记录", occurrences(text, "[DEBUG] QODER 上游响应") === 1, String(occurrences(text, "[DEBUG] QODER 上游响应")));
  check("写的是第一次的 reason", text.includes("第一次") && !text.includes("第二次"), text);
  check("重复 flush 不打日志", capture.all.length === 0, capture.all.join(" | "));
}

/* ------------------------------------------------------------------ *
 * 序列化失败不抛
 * ------------------------------------------------------------------ */
section("请求体序列化失败：记一句，不抛");

{
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const capture = captureLog();
  let threw = false;
  try {
    logUpstreamRequest("QODER", circular);
  } catch {
    threw = true;
  }
  capture.restore();

  check("序列化失败不抛", !threw);
  check(
    "序列化失败记一句",
    capture.all.some((line) => line.includes("记不下来")),
    capture.all.join(" | "),
  );
}

clearEnv();
fs.rmSync(tmp, { recursive: true, force: true });
finish();
