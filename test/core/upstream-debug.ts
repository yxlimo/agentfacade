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

/** 数一个子串出现了几次。 */
function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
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
process.env.FACADE_DEBUG_UPSTREAM_MAX_BYTES = "200";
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
