// test/core/upstream-debug.ts — 排查上游用的调试抓取：开关、落点、窗口。
//
//   node --experimental-strip-types test/core/upstream-debug.ts
//
// 这份能力记的是**用户的完整对话**与上游正文，所以钉住三件事：
//
//   * 开关没开时什么都不记（也不分配缓冲 —— 关着的时候每个流都要付这笔钱，
//     代价是每次请求都在付）；
//   * 文件只能落在数据目录里，带目录的环境变量不被"顺手取个文件名"；
//   * 响应只留头尾，总数要准，一条流只记一次；
//   * 写满按 MAX_FILES 留几代窗口，最老的删掉，不切成半条。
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

/**
 * 记录的分界：`[DEBUG] <ISO 时间戳> `。
 *
 * 不能按行切：响应记录结尾不带换行，两条记录会连在同一个"行"上。
 */
const STAMP_SOURCE = "\\[DEBUG\\] \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z ";

/** 全局匹配用；每次 match/split 都是新的一次，不会带着上次的 lastIndex。 */
function stampPattern(): RegExp {
  return new RegExp(STAMP_SOURCE, "g");
}

/** 文件里每条记录的时刻（毫秒），按出现顺序；缺一个就不是记录。 */
function recordTimes(text: string): number[] {
  return (text.match(stampPattern()) ?? []).map((marker) => Date.parse(marker.slice("[DEBUG] ".length, -1)));
}

/** 文件里每条记录去掉时间戳之后的正文，顺序同文件。 */
function recordBodies(text: string): string[] {
  return text.split(stampPattern()).slice(1);
}

/** 数带某个标记的记录有几条（不数正文里的同名片段）。 */
function recordsContaining(text: string, needle: string): number {
  return recordBodies(text).filter((body) => body.includes(needle)).length;
}

/** 同步等一小会儿：这份用例没有异步流程，不值得为 30ms 引入 await。 */
function sleepSync(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* 忙等 */
  }
}

function clearEnv(): void {
  delete process.env.FACADE_DEBUG_UPSTREAM;
  delete process.env.FACADE_DEBUG_UPSTREAM_FILE;
  delete process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES;
  delete process.env.FACADE_DEBUG_UPSTREAM_MAX_FILES;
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
  check("内容带 label", recordsContaining(text, "QODER 上游请求") === 1, recordBodies(text).map((body) => body.slice(0, 40)).join(" || "));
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
 * 上限：环境变量说了算，不设时仍是 8 MiB
 * ------------------------------------------------------------------ */
section("上限默认 8 MiB：不设环境变量时不滚存");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "default-cap.log";
{
  const pad = "d".repeat(200);
  logUpstreamRequest("QODER", { marker: "default-1", pad });
  logUpstreamRequest("QODER", { marker: "default-2", pad });

  const text = readFile("default-cap.log");
  check("默认上限下两条都在当前文件里", text.includes("default-1") && text.includes("default-2"), String(text.length));
  check("默认上限下没有滚存出 .1", !fs.existsSync(path.join(tmp, "default-cap.log.1")), filesInDataDir().join(","));
}
delete process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES;

/* ------------------------------------------------------------------ *
 * 滚存：一次写超上限就把当前文件挪成 .1，只留一代
 * ------------------------------------------------------------------ */
section("写满就滚存：当前文件是最新窗口，.1 是上一代");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "roll.log";
// 260 而不是 200：记录里现在多了一个 ISO 时间戳（约 25 字节），
// 上限得让"第一条装得下"仍然成立，否则这一段钉的就不是"没超上限不滚存"
process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = "260";
{
  const pad = "r".repeat(120);
  logUpstreamRequest("QODER", { marker: "roll-1", pad });
  check(
    "第一条没超上限时不滚存",
    !fs.existsSync(path.join(tmp, "roll.log.1")),
    filesInDataDir().join(","),
  );
  check("第一条写进了当前文件", readFile("roll.log").includes("roll-1"));

  logUpstreamRequest("QODER", { marker: "roll-2", pad });
  const gen1 = readFile("roll.log.1");
  const current = readFile("roll.log");
  check("第二条触发滚存，.1 出现了", fs.existsSync(path.join(tmp, "roll.log.1")), filesInDataDir().join(","));
  check(".1 里是第一条", gen1.includes("roll-1") && !gen1.includes("roll-2"), gen1.slice(0, 120));
  check("当前文件里是第二条", current.includes("roll-2") && !current.includes("roll-1"), current.slice(0, 120));

  logUpstreamRequest("QODER", { marker: "roll-3", pad });
  const gen1Again = readFile("roll.log.1");
  const gen2 = readFile("roll.log.2");
  check("再滚一次，.1 是第二条", gen1Again.includes("roll-2") && !gen1Again.includes("roll-1"), gen1Again.slice(0, 120));
  check(
    "更早的一代挪到 .2，不是被丢掉",
    gen2.includes("roll-1") && !gen2.includes("roll-2"),
    gen2.slice(0, 120),
  );
  check("当前文件里是第三条", readFile("roll.log").includes("roll-3"));
}

/* ------------------------------------------------------------------ *
 * 单条记录大于上限：整条写进去，不切、不死循环
 * ------------------------------------------------------------------ */
section("单条记录大于上限：整条写入，下一次写才滚存");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "big.log";
process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = "100";
{
  const huge = "B".repeat(2000);
  logUpstreamRequest("QODER", { marker: "big-1", huge });
  const text = readFile("big.log");
  check("超大单条没有被丢掉", text.includes("big-1"));
  check("超大单条整条写进同一个文件（结尾也在）", text.includes(huge + '"}'), text.slice(-40));
  check("超大单条没有先滚存出一个空文件", !fs.existsSync(path.join(tmp, "big.log.1")), filesInDataDir().join(","));

  logUpstreamRequest("QODER", { marker: "big-2" });
  check("下一次写入把超大单条滚进 .1", readFile("big.log.1").includes("big-1"), filesInDataDir().join(","));
  check("当前文件是新的那条", readFile("big.log").includes("big-2") && !readFile("big.log").includes("big-1"));
}

/* ------------------------------------------------------------------ *
 * 保留份数：MAX_FILES 说了算，最老的那一代被删掉
 * ------------------------------------------------------------------ */
section("保留份数：MAX_FILES=3 只留三个文件，最老的内容被删掉");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "ring.log";
process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = "200";
process.env.FACADE_DEBUG_UPSTREAM_MAX_FILES = "3";
{
  const pad = "f".repeat(100);
  for (let i = 1; i <= 6; i++) logUpstreamRequest("QODER", { marker: `ring-${i}`, pad });

  const ringFiles = filesInDataDir().filter((name) => name.startsWith("ring.log"));
  check("一共只留三个文件（当前 + 两代）", ringFiles.length === 3, ringFiles.join(","));
  check("当前文件里是最新的那条", readFile("ring.log").includes("ring-6") && !readFile("ring.log").includes("ring-5"), readFile("ring.log").slice(-80));
  check(".1 是它之前的那条", readFile("ring.log.1").includes("ring-5") && !readFile("ring.log.1").includes("ring-4"), readFile("ring.log.1").slice(-80));
  check(".2 是再早的那条", readFile("ring.log.2").includes("ring-4") && !readFile("ring.log.2").includes("ring-3"), readFile("ring.log.2").slice(-80));
  check("没有第四代 .3", !fs.existsSync(path.join(tmp, "ring.log.3")), ringFiles.join(","));
  const everything = ringFiles.map(readFile).join("\n");
  check("最老的两条已经不在了", !everything.includes("ring-1") && !everything.includes("ring-2"), ringFiles.join(","));
}
delete process.env.FACADE_DEBUG_UPSTREAM_MAX_FILES;

/* ------------------------------------------------------------------ *
 * 非法上限：报一句，用默认值，记录照写
 * ------------------------------------------------------------------ */
section("非法上限：报一句 warn，退回默认值，记录照写");

let badName = 0;
for (const bad of ["0", "-1", "abc", "", "1.5", "8mb"]) {
  badName++;
  const name = `bad-cap-${badName}.log`;
  clearEnv();
  process.env.FACADE_DEBUG_UPSTREAM = "1";
  process.env.FACADE_DEBUG_UPSTREAM_FILE = name;
  process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = bad;

  const capture = captureLog();
  logUpstreamRequest("QODER", { marker: `bad-${badName}` });
  capture.restore();

  check(
    `非法值 ${JSON.stringify(bad)} 报一句 warn`,
    capture.lines.warn.some((line) => line.includes("FACADE_DEBUG_UPSTREAM_MAX_BYTES")),
    capture.all.join(" | "),
  );
  check(`非法值 ${JSON.stringify(bad)} 后记录仍然写进去了`, readFile(name).includes(`bad-${badName}`), name);
  check(`非法值 ${JSON.stringify(bad)} 没有滚存`, !fs.existsSync(path.join(tmp, `${name}.1`)), filesInDataDir().join(","));
}

/* ------------------------------------------------------------------ *
 * 非法保留份数：同样报一句，用默认 30
 * ------------------------------------------------------------------ */
section("非法保留份数：报一句 warn，用默认 30，记录照写");

let badFilesName = 0;
for (const bad of ["0", "-1", "abc", ""]) {
  badFilesName++;
  const name = `bad-files-${badFilesName}.log`;
  clearEnv();
  process.env.FACADE_DEBUG_UPSTREAM = "1";
  process.env.FACADE_DEBUG_UPSTREAM_FILE = name;
  process.env.FACADE_DEBUG_UPSTREAM_MAX_FILES = bad;

  const capture = captureLog();
  logUpstreamRequest("QODER", { marker: `bad-files-${badFilesName}` });
  capture.restore();

  check(
    `非法保留份数 ${JSON.stringify(bad)} 报一句 warn`,
    capture.lines.warn.some((line) => line.includes("FACADE_DEBUG_UPSTREAM_MAX_FILES")),
    capture.all.join(" | "),
  );
  check(
    `非法保留份数 ${JSON.stringify(bad)} 后记录仍然写进去了`,
    readFile(name).includes(`bad-files-${badFilesName}`),
    name,
  );
}
delete process.env.FACADE_DEBUG_UPSTREAM_MAX_FILES;

/* ------------------------------------------------------------------ *
 * 关着的时候：滚存也不发生
 * ------------------------------------------------------------------ */
section("开关关着：上限再小也不滚存、不落文件");

clearEnv();
{
  const before = filesInDataDir().join(",");
  const rotatedBefore = filesInDataDir().filter((name) => name.endsWith(".1")).join(",");
  process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = "1";
  const capture = captureLog();
  logUpstreamRequest("QODER", { marker: "关着不记", pad: "z".repeat(500) });
  const watcher = watchUpstreamAnswer("QODER");
  watcher.push(Buffer.from("关着不记的正文"));
  watcher.flush("关着");
  capture.restore();

  check("关着时数据目录一个文件都没多", filesInDataDir().join(",") === before, `${before} → ${filesInDataDir().join(",")}`);
  check(
    "关着时没有多出任何滚存文件",
    filesInDataDir().filter((name) => name.endsWith(".1")).join(",") === rotatedBefore,
    `${rotatedBefore} → ${filesInDataDir().join(",")}`,
  );
  check("关着时连 warn 都不打", capture.all.length === 0, capture.all.join(" | "));
}
delete process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES;
// 后面的段落沿用「开着」的前提，把开关还回原状
process.env.FACADE_DEBUG_UPSTREAM = "1";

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
  check("响应记录带 label", recordsContaining(text, "ZCODE 上游响应") === 1, recordBodies(text).map((body) => body.slice(0, 40)).join(" || "));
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
  const qoderRecords = recordsContaining(text, "QODER 上游响应");
  check("只写了一条响应记录", qoderRecords === 1, `${qoderRecords}：${recordBodies(text).map((body) => body.slice(0, 40)).join(" || ")}`);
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

/* ------------------------------------------------------------------ *
 * 时间戳：每条落盘记录都带时刻，静默的响应能配回它的请求
 * ------------------------------------------------------------------ */
section("落盘记录带时间戳：请求记落盘时刻，响应记 flush 时刻");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
process.env.FACADE_DEBUG_UPSTREAM_FILE = "stamped.log";
{
  const beforeRequest = Date.now();
  logUpstreamRequest("QODER", { marker: "stamped-1" });
  const afterRequest = Date.now();

  const watcher = watchUpstreamAnswer("QODER", { headBytes: 4, tailBytes: 4 });
  watcher.push(Buffer.from("tail"));
  // 创建与 flush 之间隔开一段：判据是「记的是 flush 那一刻」，不是创建那一刻
  sleepSync(30);
  const beforeFlush = Date.now();
  watcher.flush("静默");
  const afterFlush = Date.now();

  const text = readFile("stamped.log");
  const bodies = recordBodies(text);
  const times = recordTimes(text);
  const requestAt = times[0] ?? Number.NaN;
  const responseAt = times[1] ?? Number.NaN;

  check(
    "每条记录都以 [DEBUG] + ISO 时间戳开头",
    bodies.length === 2 && times.length === 2 && times.every((one) => Number.isFinite(one)),
    `${bodies.length} 条：${bodies.map((body) => body.slice(0, 40)).join(" || ")}`,
  );
  check(
    "请求的时间戳是落盘那一刻",
    requestAt >= beforeRequest && requestAt <= afterRequest,
    `${requestAt} / ${beforeRequest}..${afterRequest}`,
  );
  check(
    "响应的时间戳是 flush 那一刻，不是创建那一刻",
    responseAt >= beforeFlush && responseAt <= afterFlush,
    `${responseAt} / flush ${beforeFlush}..${afterFlush}（创建在 flush 前 30ms）`,
  );
  check("同一轮里请求早于响应", requestAt < responseAt, `${requestAt} < ${responseAt}`);
  check(
    "时间戳是毫秒精度 UTC（新 Date().toISOString() 的形状）",
    text.includes(`[DEBUG] ${new Date(responseAt).toISOString()} QODER 上游响应`),
    text.slice(-160),
  );
}

/* ------------------------------------------------------------------ *
 * 控制台那一路：格式一个字都不变
 * ------------------------------------------------------------------ */
section("控制台那一路不带时间戳：[DEBUG] <label> 上游请求：…");

clearEnv();
process.env.FACADE_DEBUG_UPSTREAM = "1";
{
  const capture = captureLog();
  logUpstreamRequest("QODER", { marker: "console-1" });
  const watcher = watchUpstreamAnswer("QODER");
  watcher.push(Buffer.from("console"));
  watcher.flush("控制台");
  capture.restore();

  const requestLine = capture.all.find((line) => line.includes("上游请求")) ?? "";
  const responseLine = capture.all.find((line) => line.includes("上游响应")) ?? "";
  const anyStamp = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.test(capture.all.join("\n"));

  check(
    "控制台的请求行仍是 [DEBUG] <label> 上游请求：<body>",
    requestLine === '[DEBUG] QODER 上游请求：{"marker":"console-1"}',
    requestLine.slice(0, 120),
  );
  check(
    "控制台的响应行仍是 [DEBUG] <label> 上游响应（<reason>）",
    responseLine.startsWith("[DEBUG] QODER 上游响应（控制台）："),
    responseLine.slice(0, 120),
  );
  check("控制台那一路一个时间戳都没有", !anyStamp, capture.all.join(" | ").slice(0, 300));
}

clearEnv();
fs.rmSync(tmp, { recursive: true, force: true });
finish();
