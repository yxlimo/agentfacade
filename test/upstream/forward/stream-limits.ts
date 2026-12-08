// test/upstream/forward/stream-limits.ts — 两道闸与下层超时的关系，一次说清。
//
//   node --experimental-strip-types test/upstream/forward/stream-limits.ts
//
// 离线：只 import 两个模块，不起服务、不连任何上游、不监听端口。
//
// 事故链（生产实录）：
//
//   [DELIVER] terminated
//   [ROUTE]  openai account=13 cannot serve it (timeout UND_ERR_BODY_TIMEOUT)
//   [REQ]    coder-a 312523ms
//
// 下层（undici 的 bodyTimeout，300s）比上层的闸门（生产把空闲设成 360s）先掐断，
// 于是客户端收到的是 Node 那句 `terminated`，闸门的配置与那句人话全都没用上。
//
// 这条测试盯住三件事：
//   1. 不变式：下层的 bodyTimeout **严格大于**闸门的上限（STREAM_LIMIT_MAX_MS）——
//      不变式写在 lib/core/fetch-dispatcher.ts 的 FETCH_BODY_TIMEOUT_MS（由上限推导，
//      不是另一个魔数），断言在这里；
//   2. 夹取：超过上限的夹到上限，0 与负数原样保留（那是「关闸」，不是夹取）；
//   3. 夹取判断：streamLimitWasCapped() 对上面每一个值都判对。

import {
  STREAM_FIRST_FRAME_DEFAULT_MS,
  STREAM_IDLE_DEFAULT_MS,
  STREAM_LIMIT_MAX_MS,
  clampStreamLimit,
  streamLimitWasCapped,
} from "../../../lib/upstream/forward/stream-limits.ts";
import {
  FETCH_BODY_TIMEOUT_MS,
  fetchTimeoutOptions,
  fetchTimeoutsAreLooserThanStreamLimit,
} from "../../../lib/core/fetch-dispatcher.ts";
import { check, section, finish } from "../../shared/harness.ts";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "stream-limits-check-"));


/* ------------------------------------------------------------------ *
 * 一、下层必须比上层的上限更松
 * ------------------------------------------------------------------ */

section("下层的 bodyTimeout 严格大于闸门上限");

check(
  "bodyTimeout 严格大于 STREAM_LIMIT_MAX_MS",
  fetchTimeoutOptions().bodyTimeout > STREAM_LIMIT_MAX_MS,
  `${fetchTimeoutOptions().bodyTimeout} vs ${STREAM_LIMIT_MAX_MS}`,
);
check(
  "推导出来的那一个数也严格大于上限",
  FETCH_BODY_TIMEOUT_MS > STREAM_LIMIT_MAX_MS,
  `${FETCH_BODY_TIMEOUT_MS} vs ${STREAM_LIMIT_MAX_MS}`,
);
check("不变式的问句答的是「是」", fetchTimeoutsAreLooserThanStreamLimit() === true);
check(
  "下层的 headersTimeout 与 bodyTimeout 一样松（头迟到的流也一样由闸门说话）",
  fetchTimeoutOptions().headersTimeout > STREAM_LIMIT_MAX_MS,
  String(fetchTimeoutOptions().headersTimeout),
);
check(
  "bodyTimeout 是由上限推导的，不是另一个魔数",
  FETCH_BODY_TIMEOUT_MS === Math.ceil(STREAM_LIMIT_MAX_MS * 1.5),
  `${FETCH_BODY_TIMEOUT_MS}`,
);

/* ------------------------------------------------------------------ *
 * 二、夹取
 * ------------------------------------------------------------------ */

section("夹取：超过上限的夹到上限，0 与负数原样保留");

const CLAMPS: [number, number][] = [
  [900_000, 600_000],
  [0, 0],
  [-1, -1],
  [180_000, 180_000],
];

for (const [input, want] of CLAMPS) {
  check(`clampStreamLimit(${input}) = ${want}`, clampStreamLimit(input) === want, String(clampStreamLimit(input)));
}

check(
  `夹取用到的上限就是 ${STREAM_LIMIT_MAX_MS}`,
  clampStreamLimit(STREAM_LIMIT_MAX_MS) === STREAM_LIMIT_MAX_MS,
  String(clampStreamLimit(STREAM_LIMIT_MAX_MS)),
);
check(
  "上限之上一点点也要夹",
  clampStreamLimit(STREAM_LIMIT_MAX_MS + 1) === STREAM_LIMIT_MAX_MS,
  String(clampStreamLimit(STREAM_LIMIT_MAX_MS + 1)),
);
check(
  "默认值都在上限之内（默认值不该被夹）",
  STREAM_FIRST_FRAME_DEFAULT_MS <= STREAM_LIMIT_MAX_MS && STREAM_IDLE_DEFAULT_MS <= STREAM_LIMIT_MAX_MS,
  `${STREAM_FIRST_FRAME_DEFAULT_MS} / ${STREAM_IDLE_DEFAULT_MS}`,
);

section("夹取：非有限值各归其位");

check(
  "Infinity 夹到上限",
  clampStreamLimit(Infinity) === STREAM_LIMIT_MAX_MS,
  String(clampStreamLimit(Infinity)),
);
check(
  "-Infinity 表示关闸（与 0 负数同义）",
  clampStreamLimit(-Infinity) === -Infinity,
  String(clampStreamLimit(-Infinity)),
);
check(
  "NaN 原样交回调用方（不在夹取里自己发明默认值）",
  Number.isNaN(clampStreamLimit(NaN)),
  String(clampStreamLimit(NaN)),
);
check(
  "守门：clampStreamLimit 对任何输入都不返回 Infinity（否则 setTimeout 变 1ms）",
  ![Infinity, -Infinity, NaN, 900_000, 0, 180_000].some((v) => clampStreamLimit(v) === Infinity),
);

/* ------------------------------------------------------------------ *
 * 三、夹取判断
 * ------------------------------------------------------------------ */

section("streamLimitWasCapped() 的判断");

const CAPPED: [number, boolean][] = [
  [900_000, true],
  [0, false],
  [-1, false],
  [180_000, false],
];

for (const [input, want] of CAPPED) {
  check(`streamLimitWasCapped(${input}) = ${want}`, streamLimitWasCapped(input) === want, String(streamLimitWasCapped(input)));
}

check("上限本身不算被夹", streamLimitWasCapped(STREAM_LIMIT_MAX_MS) === false);
check("上限之上算被夹", streamLimitWasCapped(STREAM_LIMIT_MAX_MS + 1) === true);
check("Infinity 算被夹（它确实被夹到上限了）", streamLimitWasCapped(Infinity) === true);
check("-Infinity 不算被夹（它表示关闸，不是被夹）", streamLimitWasCapped(-Infinity) === false);
check("NaN 不算被夹（它原样交回，不是被夹）", streamLimitWasCapped(NaN) === false);

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 5. 生产默认值
 * ------------------------------------------------------------------ */

section("生产默认值：等首帧 5 分钟，中途沉默 3 分钟");

// 这条测试的进程把两个上限都调短了，所以默认值只能从模块导出的那两个常量
// 确认。调错的默认值比没有还糟：首帧那个太短，一条 thinking 的流会被砍在
// 中间；太长，一条真的挂住的请求要等更久才换目标。
check("等首帧的默认值是 300000ms", STREAM_FIRST_FRAME_DEFAULT_MS === 300_000, String(STREAM_FIRST_FRAME_DEFAULT_MS));
check("中途沉默的默认值是 180000ms", STREAM_IDLE_DEFAULT_MS === 180_000, String(STREAM_IDLE_DEFAULT_MS));
check(
  "等第一帧比中途沉默等得久",
  STREAM_FIRST_FRAME_DEFAULT_MS > STREAM_IDLE_DEFAULT_MS,
  `${STREAM_FIRST_FRAME_DEFAULT_MS} vs ${STREAM_IDLE_DEFAULT_MS}`,
);
// 「闸关掉」那一段要起一个子进程：上限在模块求值时读一次，换进程才换得掉。
interface ChildReport {
  writes?: number;
  flushes?: number;
  failure?: string | null;
  phase?: string;
  sawErrorFrame?: boolean;
  cancelled?: boolean;
  threw?: string;
}
/** 中途那个窗口：自测不能真等几分钟。 */
const IDLE_MS = 150;
const tmp = process.env.FACADE_DATA_DIR as string;

/* ------------------------------------------------------------------ *
 * 6. 两个上限设成 0：闸关掉
 * ------------------------------------------------------------------ */

section("两个上限设成 0：闸关掉");

// 0 是「关闸」：生产旋钮的契约，得钉住。两个值各管各的上限。上限在模块求值时
// 读一次，所以只能换个进程跑。同时钉住那两句 warn：闸被关掉不能是悄悄的。
{
  const deliverUrl = new URL("../../../lib/upstream/forward/index.ts", import.meta.url).href;
  const CHILD = `
const http = await import("node:http");
const { deliverOpenAIStream } = await import(process.env.DELIVER_URL);
const MODE = process.env.MODE;
let cancelled = false;
let failure = null;
let writes = 0;
let sawErrorFrame = false;
let flushes = 0;
let started = false;
let threw = null;
let sent = false;
const body = new ReadableStream({
  async pull(controller) {
    // ONE：先吐一帧，然后就安静（中途停住那条）。
    if (MODE === "ONE" && !sent) {
      sent = true;
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\\n\\n'));
      return;
    }
    // NEVER（默认）：一帧都不吐。
    await new Promise(() => {});
  },
  cancel() { cancelled = true; },
});
const server = http.default.createServer(async (_req, res) => {
  const ctx = { res, status: 200, respond: false };
  const write = res.write.bind(res);
  res.write = (chunk, ...rest) => {
    writes++;
    if (String(chunk).includes('"error"')) sawErrorFrame = true;
    return write(chunk, ...rest);
  };
  const flush = res.flushHeaders.bind(res);
  res.flushHeaders = () => { flushes++; return flush(); };
  started = true;
  try {
    await deliverOpenAIStream(ctx, body, "openai", "fake-model", undefined, undefined, (e) => { failure = e; });
  } catch (e) {
    threw = String(e && e.name ? e.name : e);
  }
});
await new Promise((resolve) => server.listen(0, resolve));
const client = http.default.request({ port: server.address().port, host: "127.0.0.1", path: "/", method: "POST" });
client.on("error", () => {});
client.end("{}");
while (!started) await new Promise((resolve) => setTimeout(resolve, 5));
await new Promise((resolve) => setTimeout(resolve, 3 * ${IDLE_MS}));
console.log("CHILD " + JSON.stringify({
  writes,
  flushes,
  sawErrorFrame,
  threw,
  cancelled,
  failure: failure ? String(failure.name) : null,
  phase: failure && failure.phase ? String(failure.phase) : null,
}));
server.closeAllConnections?.();
server.close();
process.exit(0);
`;

  const runChild = (opts: { mode: "NEVER" | "ONE"; idleMs: number; firstFrameMs: number }) =>
    new Promise<{ report: ChildReport | null; stderr: string; code: number | null }>((resolve) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", CHILD], {
        env: {
          ...process.env,
          DELIVER_URL: deliverUrl,
          MODE: opts.mode,
          ROUTER_STREAM_IDLE_MS: String(opts.idleMs),
          ROUTER_FIRST_FRAME_MS: String(opts.firstFrameMs),
          FACADE_DATA_DIR: tmp,
        },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c.toString()));
      child.stderr.on("data", (c) => (err += c.toString()));
      child.on("close", (code) => {
        const line = out.split("\n").find((l) => l.startsWith("CHILD "));
        let report: ChildReport | null = null;
        if (line) {
          try {
            report = JSON.parse(line.slice("CHILD ".length));
          } catch {
            report = null;
          }
        }
        resolve({ report, stderr: err, code });
      });
      // 挂住的子进程不许把整条测试吊住。
      setTimeout(() => child.kill(), 20_000).unref?.();
    });

  const off = await runChild({ mode: "NEVER", idleMs: 0, firstFrameMs: 0 });
  check("子进程正常退出了", off.code === 0, `exit ${off.code}：${off.stderr.slice(0, 300)}`);
  check("一帧都没写（没有 error 帧）", off.report?.writes === 0, String(off.report?.writes));
  check("一个头也没发", off.report?.flushes === 0, String(off.report?.flushes));
  check("网关没有报超时", off.report?.failure === null, String(off.report?.failure));
  check("上游没被取消", off.report?.cancelled === false, String(off.report?.cancelled));
  check("关中途那道闸时打了一行 warn", off.stderr.includes("空闲上限被设成 0"), off.stderr.slice(0, 300));
  check("关首帧那道闸时也打了一行 warn", off.stderr.includes("首帧上限被设成 0"), off.stderr.slice(0, 300));

  // 控制组一：上游吐一帧然后安静，中途那道闸 150ms —— 它就该写一条 error 帧
  // （头那时已经发了）。没有这一组，上面那几张 ok 只能证明「什么都没发生」。
  const mid = await runChild({ mode: "ONE", idleMs: IDLE_MS, firstFrameMs: 60_000 });
  check("控制组（中途）：报的是超时", mid.report?.failure === "TimeoutError", String(mid.report?.failure));
  check("控制组（中途）：报的是中途那一次", mid.report?.phase === "mid-stream", String(mid.report?.phase));
  check("控制组（中途）：客户端收到了一条 error 帧", mid.report?.sawErrorFrame === true, String(mid.report?.sawErrorFrame));
  check("控制组（中途）：头发过一次（第一帧就到了）", mid.report?.flushes === 1, String(mid.report?.flushes));
  check("控制组（中途）：上游被取消了", mid.report?.cancelled === true, String(mid.report?.cancelled));

  // 控制组二：上游一帧都不吐，首帧那道闸 150ms、中途那道 60s —— 报的必须是
  // 首帧那一次，而且没发过头（头没发，路由器才能换目标）。
  const first = await runChild({ mode: "NEVER", idleMs: 60_000, firstFrameMs: IDLE_MS });
  check("控制组（首帧）：报的是超时", first.report?.failure === "TimeoutError", String(first.report?.failure));
  check("控制组（首帧）：报的是首帧那一次", first.report?.phase === "first-frame", String(first.report?.phase));
  check("控制组（首帧）：一个头也没发", first.report?.flushes === 0, String(first.report?.flushes));
  check("控制组（首帧）：一帧也没写", first.report?.writes === 0, String(first.report?.writes));
  check("控制组（首帧）：往外抛了（能换目标）", first.report?.threw === "TimeoutError", String(first.report?.threw));
  check("控制组（首帧）：上游被取消了", first.report?.cancelled === true, String(first.report?.cancelled));
}
finish();
