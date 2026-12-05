// test/runtime/periodic.ts — 会话是按客户端的节奏自己刷新的。
//
//   node --experimental-strip-types test/runtime/periodic.ts
//
// 官方客户端不等请求来了才换令牌：它自己按时间表换。所以网关也这样——
// 一个定时器，令牌快到点就换掉，请求来的时候拿到的令牌一定是还能用的。
//
// 这里登记一个假的种类，看定时器会不会按它的办法去刷；顺便看刷不出来的时候
// 是不是只说一次（别刷屏）。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { captureLog } from "../shared/log-capture.ts";
import { check, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "session-refresh-"));
process.env.FACADE_DATA_DIR = tmp;

/* ------------------------------------------------------------------ *
 * 定时器关掉的那一场：跑在另一个进程里
 * ------------------------------------------------------------------ *
 *
 * PERIODIC_ENABLED 是进程级的开关（配置读一次就定了），同一个进程没法既是开着
 * 的又是关着的。所以这一场由本文件自己再起一个进程跑：那个进程带着
 * FACADE_TEST_PERIODIC_CASE=off 与 PERIODIC_ENABLED=false 进来，走下面这一段，
 * 别的进程跑主流程。
 */
if (process.env.FACADE_TEST_PERIODIC_CASE === "off") {
  const { addAccount: addOffAccount } = await import("../../lib/platform/providers.ts");
  const { registerKind: registerOffKind } = await import("../../lib/upstream/provider-kinds.ts");
  const { runPeriodicOnce: runOffOnce, startPeriodic: startOffPeriodic } = await import(
    "../../lib/runtime/periodic.ts"
  );
  const { registerQuotaPlugin: registerOffQuotaPlugin } = await import(
    "../../lib/core/quota-plugin-registry.ts"
  );
  const { insertVendorPlatform: insertOffVendorPlatform } = await import(
    "../shared/vendor-platform.ts"
  );

  const offRefreshed: string[] = [];
  // 扫余额走的是额度插件（kind 上没有 scan 这一格了）：登记一个对准桩种类
  // 那个假地址的插件，probe 被叫到就记一笔 —— 断言「没扫」才有判据。
  const offProbed: string[] = [];
  registerOffQuotaPlugin({
    id: "periodic-off-probe",
    label: "探测计数",
    baseUrls: ["http://127.0.0.1"],
    fields: [],
    probe: async (account) => {
      offProbed.push(account.id);
      return { state: "unknown", views: [], recoverAt: null, message: "" };
    },
  });

  /** 一个种类，只记下「刷新过」。 */
  function stubOffKind(kind: string): void {
    registerOffKind({
      kind,
      label: `测试种类 ${kind}`,
      login: "device",
      // 定时器不动凭据，「能不能推理」不在这些断言里；按会话种类登记。
      inferWith: "session",
      baseUrl: () => "http://127.0.0.1",
      credential: () => ({
        kind: "session",
        status: 0 as never,
        fingerprint: "",
        expiresAt: 0,
        remainingSec: 0,
        warning: false,
        detail: "",
        generation: 0,
      }),
      // 凭据形状不归这些测试管：只登记一个空形状的声明（凭据这一单不在这里验）。
      credentials: { title: "", slots: () => [], fields: () => [], write: () => 0 },
      models: () => [],
      quotas: () => [],
      outOfCredits: () => false,
      refresh: async (provider) => {
        offRefreshed.push(provider.id);
      },
      // 不给 scan：kind 上没有这一格了，扫余额是额度插件的事（上面登记的 probe）。
    });
  }

  // 厂商行迁移之后 kind 是 openai（lib/store/index.ts 的
  // migrateLegacyVendorKinds）：桩要按行上真正带的那个 kind 登记，否则桩是空转，
  // 「没有换令牌」这条断言就没有牙齿（开关坏掉时它照样绿）。
  insertOffVendorPlatform("tokenrhythm");
  insertOffVendorPlatform("qiniu");
  stubOffKind("openai");

  addOffAccount({ platform: "tokenrhythm", alias: "第一个" });
  addOffAccount({ platform: "qiniu", alias: "第二个" });

  console.log("定时器关了：不换令牌，也不扫余额");

  await runOffOnce();
  check("没有换令牌", offRefreshed.length === 0, JSON.stringify(offRefreshed));
  check("没有扫余额", offProbed.length === 0, JSON.stringify(offProbed));

  console.log("");
  console.log("startPeriodic 也不起定时器");

  const offCaptured = captureLog({ methods: ["info"] });
  startOffPeriodic();
  const offLogs = offCaptured.all;
  offCaptured.restore();
  await new Promise((r) => setTimeout(r, 300));
  check("没有换令牌", offRefreshed.length === 0, JSON.stringify(offRefreshed));
  check("说了为什么不动", offLogs.some((l) => l.includes("PERIODIC_ENABLED")), JSON.stringify(offLogs));

  finish();
}


const { addAccount } = await import("../../lib/platform/providers.ts");
const { registerKind } = await import("../../lib/upstream/provider-kinds.ts");
const { runPeriodicOnce } = await import("../../lib/runtime/periodic.ts");

let refreshed: string[] = [];
let failWith: Error | null = null;

/**
 * 一个种类，只记下「刷新过」「扫过」。
 *
 * 迁移后两行的 kind 都是 openai：定时器看的是注册表，与上游没有关系，所以
 * 这里直接顶掉 openai 这一个真种类，两个平台的账号都走它。没有凭据时不会
 * 去问上游，测试全程离线。
 */
function stubKind(kind: string): void {
  registerKind({
    kind,
    label: `测试种类 ${kind}`,
    login: "device",
    // 凭据这一单不在这里验；按会话种类登记，让注册表收得下。
    inferWith: "session",
    baseUrl: () => "http://127.0.0.1",
    credential: () => ({
      kind: "session",
      status: 0 as never,
      fingerprint: "",
      expiresAt: 0,
      remainingSec: 0,
      warning: false,
      detail: "",
      generation: 0,
    }),
    // 凭据形状不归这些测试管：只登记一个空形状的声明（凭据这一单不在这里验）。
    credentials: { title: "", slots: () => [], fields: () => [], write: () => 0 },
    models: () => [],
    quotas: () => [],
    outOfCredits: () => false,
    refresh: async (provider) => {
      if (failWith) throw failWith;
      refreshed.push(provider.id);
    },
  });
}

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
insertVendorPlatform("tokenrhythm");
insertVendorPlatform("qiniu");

stubKind("openai");

const rhythmAccount = addAccount({ platform: "tokenrhythm", alias: "第一个" });
const qiniuAccount = addAccount({ platform: "qiniu", alias: "第二个" });

console.log("定时刷新");

await runPeriodicOnce();
check("两个账号都刷了", refreshed.length === 2, JSON.stringify(refreshed));
check(
  "刷的是账号自己的 id",
  refreshed.includes(rhythmAccount.id!) && refreshed.includes(qiniuAccount.id!),
  JSON.stringify(refreshed),
);

// 余额的定时那一件事不再是 kind.scan：它是「余额到期优先」平台的重新钉号
// （repinBalancedPlatforms，按平台那一行的策略）。给中转站标上这个策略，
// 看定时器真的把它的账号钉住了。
const { setPlatformPolicy } = await import("../../lib/platform/platforms.ts");
const { pinnedAccountOf } = await import("../../lib/router/balance-order.ts");
setPlatformPolicy("tokenrhythm", "expiry_first");
await runPeriodicOnce();
check(
  "余额到期优先的平台被定时器重新钉号",
  pinnedAccountOf("tokenrhythm") === rhythmAccount.id,
  String(pinnedAccountOf("tokenrhythm")),
);

console.log("");
console.log("平台自己的定时活");

// 定时器上的活来自模块（periodicJobs），不是定时器里写死的一步：把某一步从
// 模块上拿掉，它就不在定时器上了。ZCode 的活动额度领取是目前唯一的一件。
const { registerPlatformModule, platformModulesWith } = await import("../../lib/upstream/platform-module.ts");
const jobsOnTimer = (): string[] =>
  platformModulesWith("periodicJobs").flatMap((module) => (module.periodicJobs ?? []).map((job) => `${module.id}:${job.id}`));
check(
  "定时器上有 ZCode 的领取",
  jobsOnTimer().includes("zcode:claim"),
  JSON.stringify(jobsOnTimer()),
);

// 登记一家假的平台：它的活该被执行 —— 定时器只认模块，不认平台的名字。
let stubJobRuns = 0;
registerPlatformModule({
  id: "periodic-stub",
  periodicJobs: [
    {
      id: "stub-job",
      intervalMs: 0,
      run: async () => {
        stubJobRuns++;
      },
    },
  ],
});
await runPeriodicOnce();
check("平台登记在模块上的活被做到了", stubJobRuns === 1, String(stubJobRuns));


console.log("");
console.log("刷不出来的时候别刷屏");

failWith = new Error("refresh rejected (invalid_grant)");
const captured = captureLog({ methods: ["warn"] });
await runPeriodicOnce();
await runPeriodicOnce();
await runPeriodicOnce();
const warnings = captured.all;
captured.restore();

check(
  "每个账号只说一次",
  warnings.filter((w) => w.includes("invalid_grant")).length === 2,
  JSON.stringify(warnings),
);
check(
  "说的是哪个账号",
  warnings.some((w) => w.includes(`[AUTH] ${rhythmAccount.id}:`)),
  JSON.stringify(warnings),
);

console.log("");
console.log("刷得出来之后就不再提这件事");

failWith = null;
const before = warnings.length;
await runPeriodicOnce();
check("没有新的警告", warnings.length === before, JSON.stringify(warnings.slice(before)));


console.log("");
console.log("定时器不叠着跑");

// 平台那边是假的：本地起一个 HTTP 服务冒充 OAuth 服务，数它被问了几次。
let minimaxTokenCalls = 0;
const fakeOAuth = http.createServer((req, res) => {
  const chunks: string[] = [];
  req.on("data", (c) => chunks.push(String(c)));
  req.on("end", () => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/oauth2/token")) {
      minimaxTokenCalls++;
      return send(200, {
        access_token: "mmoat_new_access",
        refresh_token: "mmort_new_refresh",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "agent.default",
      });
    }
    send(404, { error: "not_found" });
  });
});
await new Promise<void>((resolve) => fakeOAuth.listen(0, "127.0.0.1", resolve));
const oauthPort = (fakeOAuth.address() as { port: number }).port;
process.env.MINIMAX_OAUTH_ORIGIN = `http://127.0.0.1:${oauthPort}`;

// 慢账号：让一轮跑久一点，第二轮在第一轮没结束时来了，不该叠上去。
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("qoder");
addAccount({ platform: "qoder", alias: "慢账号" });

const callsBefore = minimaxTokenCalls;
await Promise.all([runPeriodicOnce(), runPeriodicOnce(), runPeriodicOnce()]);
check("同时叫三轮，平台没有被多问", minimaxTokenCalls === callsBefore, `${callsBefore} → ${minimaxTokenCalls}`);
fakeOAuth.close();
console.log("");
console.log("定时器关掉的那一场（另一个进程）");
const offChild = spawnSync(
  process.execPath,
  ["--experimental-strip-types", fileURLToPath(import.meta.url)],
  {
    env: {
      ...process.env,
      FACADE_TEST_PERIODIC_CASE: "off",
      PERIODIC_ENABLED: "false",
      FACADE_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "periodic-off-")),
    },
    encoding: "utf8",
  },
);
check(
  "关掉开关的那一场也绿",
  offChild.status === 0,
  `exit=${String(offChild.status)}\n${offChild.stdout ?? ""}${offChild.stderr ?? ""}`,
);

finish();
