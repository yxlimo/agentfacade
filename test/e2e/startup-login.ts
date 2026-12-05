// test/e2e/startup-login.ts — 启动时的登录扫描（整流程：假上游 + 真网关）。
//
//   FACADE_DATA_DIR=/tmp/xxx node --experimental-strip-types test/e2e/startup-login.ts
//
// 钉的是 lib/router/bootstrap.ts 的 ensureSessions()：启动时对**每个声明了
// ensureSession 的平台**、**每个开着且没会话的账号**发起登录，日志打
// `  [AUTH] <账号>: …`。量四件事：
//
//   1. 没会话的账号：真的去登录了，而且失败（假上游对 device-token 轮询答 500）。
//      「试过且失败」是这条链的形状 —— 不是等 5 分钟超时，也不是静默跳过。
//   2. 关着的账号：一行 [AUTH] 都没有（providersNeedingLogin 只看开着的）。
//   3. 没声明 ensureSession 的平台（tokenrhythm）：一行 [AUTH] 都没有。
//   4. 有会话的账号：走的是「已经有会话」那一类（session ok），不重新登录。
//
// 假上游只答 500：登录要的是「试过」，不是「成功」。真上游一个都不碰。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import { saveSession } from "../../lib/qoder/auth/session.ts";
import { addAccount, updateProvider } from "../../lib/platform/providers.ts";
import { startFakeUpstream } from "../shared/fake-upstream.ts";
import { ensureSimulatedPlatform } from "../shared/simulated-platform.ts";
import { insertVendorPlatform } from "../shared/vendor-platform.ts";
import { check, section, finish, sleep, startGateway } from "../shared/harness.ts";

const dataDir = process.env.FACADE_DATA_DIR;
if (!dataDir) throw new Error("这个用例要在 FACADE_DATA_DIR 上跑（data-dir-setup.ts 已经建了一个）");

/** 等 [AUTH] 行出现最多多久（毫秒）。登录是后台跑的，这里给它时间。 */
const WAIT_MS = 15_000;

const now = Date.now();
const year = now + 365 * 24 * 3600 * 1000;

/** Qoder 的会话：形状与真实那份一致（describe/refresh 会按字段读）。 */
function qoderSession() {
  return {
    schemaVersion: 1,
    region: "global" as const,
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: "dt-test-access-token",
    refreshToken: "drt-test-refresh-token",
    userId: "00000000-0000-0000-0000-000000000000",
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    machineId: "00000000-0000-4000-8000-000000000000",
    machineToken: "test-machine-token",
    machineType: "test-machine-type",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

/* ------------------------------------------------------------------ *
 * 一、起假上游：device-token 轮询答 500
 * ------------------------------------------------------------------ */

// 网关启动时如果没有会话，会开浏览器设备流并**轮询** deviceToken/poll。真上游
// 那里 404 = 用户还没点，是等待；这里给 500 = 服务端拒绝，登录当场失败。
// 要的就是「立刻失败」：超时那条路要等 5 分钟，量不出东西来。
const fake = await startFakeUpstream((req) => {
  if (req.url.includes("/deviceToken/poll")) {
    return { status: 500, body: {} };
  }
  return undefined;
});

/* ------------------------------------------------------------------ *
 * 二、起网关之前把行建好
 * ------------------------------------------------------------------ */

// 启动不再播种平台行，测试自己造：模拟客户端从目录取，厂商行造迁移后的形状。
ensureSimulatedPlatform("qoder");
// 中转站：kind 是 openai、地址指到假上游 —— 不指过去的话，启动时的目录刷新会去
// 问真平台（离线测试不许碰真上游）。
insertVendorPlatform("tokenrhythm", "tokenrhythm", { baseUrl: `${fake.url}/tokenrhythm/v1` });

function accountOf(platform: string, alias: string): string {
  const made = addAccount({ platform, alias });
  if (!made.ok || !made.id) throw new Error(`加不了 ${platform} 的账号：${made.message}`);
  return made.id;
}

/** 有会话：启动时应该只说「会话还在」。 */
const withSession = accountOf("qoder", "有会话");
/** 没会话：启动时应该去登录，而且（对 500）失败。 */
const noSession = accountOf("qoder", "没会话");
/** 关着：一个字节的登录都不该发生。 */
const switchedOff = accountOf("qoder", "关着");
/** 没声明 ensureSession 的平台：它的账号不该出现 [AUTH]。 */
const otherPlatform = accountOf("tokenrhythm", "中转站");

saveSession(qoderSession(), withSession, { force: true });
const offResult = updateProvider(switchedOff, { enabled: false });
if (!offResult.ok) throw new Error(`关不掉账号 ${switchedOff}：${offResult.message}`);

/* ------------------------------------------------------------------ *
 * 三、起网关，等 [AUTH] 行
 * ------------------------------------------------------------------ */

const gw = await startGateway({
  dataDir,
  env: {
    BENEFITS_DISABLED: "1",
    // 四个上游地址全指到假上游（名字见 test/shared/serve.ts:156-159）。
    QODER_GLOBAL_OPENAPI_BASE: `${fake.url}/openapi-global`,
    QODER_CN_OPENAPI_BASE: `${fake.url}/openapi-cn`,
    QODER_GLOBAL_LEGACY_BASE: `${fake.url}/qoder-legacy`,
    QODER_CN_INFER_BASE: `${fake.url}/qoder-legacy`,
    // 兜底：万一 500 没被当成失败，也别在这儿挂 5 分钟。
    QODER_POLL_TIMEOUT_MS: "5000",
    QODER_POLL_INTERVAL_MS: "100",
    TOKENRHYTHM_INFER_BASE: `${fake.url}/tokenrhythm/v1`,
  },
});

/** 日志里某一行。 */
function lineWith(fragment: string): string {
  return gw.log().split("\n").find((line) => line.includes(fragment)) ?? "";
}

/** 某个账号的 [AUTH] 行。 */
function authLine(account: string): string {
  return lineWith(`[AUTH] ${account}:`);
}

const deadline = Date.now() + WAIT_MS;
while (Date.now() < deadline) {
  if (authLine(noSession) && authLine(withSession)) break;
  await sleep(100);
}

section("启动时的登录扫描（假上游 + 真网关）");

// ① 没会话：真的去登录了，失败文案落在日志里。
// 500 之后 qoder 的轮询把它当成「服务端拒绝」抛 AuthError（lib/qoder/auth/device.ts），
// bootstrap 用 log.warn 打出来 —— 所以这一行是 [AUTH] <id>: device poll failed (HTTP 500)。
const failedLine = authLine(noSession);
check(
  "① 没会话的账号去登录了，且是失败文案",
  failedLine.includes("device poll failed") && failedLine.includes("HTTP 500"),
  failedLine || `没有 [AUTH] 行；日志尾部：${gw.log().slice(-400)}`,
);
// 请求确实落到了假上游的 device-token 轮询端点（不是别的路径、也不是没发）。
check(
  "① 登录请求落在假上游的 deviceToken/poll 上",
  fake.requests.some((r) => r.url.includes("/deviceToken/poll")),
  fake.requests.map((r) => r.url).join(",") || "假上游一个请求都没收到",
);

// ② 关着的账号：一行都没有。这才是「关了就真的不看」。
check("② 关着的账号没有 [AUTH] 行", authLine(switchedOff) === "", authLine(switchedOff));

// ③ 没声明 ensureSession 的平台：一行都没有。
check("③ 没声明登录的平台没有 [AUTH] 行", authLine(otherPlatform) === "", authLine(otherPlatform));

// ④ 有会话：session ok，不重新登录。
const presentLine = authLine(withSession);
check(
  "④ 有会话的账号是 session ok",
  presentLine.includes("session ok"),
  presentLine || `没有 [AUTH] 行；日志尾部：${gw.log().slice(-400)}`,
);

section("四条 [AUTH] 行原文");
console.log(
  gw
    .log()
    .split("\n")
    .filter((line) => line.includes("[AUTH]"))
    .map((line) => `    ${line.trim()}`)
    .join("\n") || "    （一行都没有）",
);
console.log(`    假上游收到：${fake.requests.map((r) => r.url).join(", ") || "（无）"}`);

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

await gw.stopAndWait();
await fake.close();
fs.rmSync(dataDir, { recursive: true, force: true });

finish();
