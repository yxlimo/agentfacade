// test/cooldown-check.ts — 账号的冷却：失败之后那个账号不再被路由到。
//
//   node --experimental-strip-types test/cooldown-check.ts
//
// 离线：假上游是本机的 http 服务，一个真请求都不发出去，不花任何额度。
//
// 覆盖的是 2026-10-30 要的那件事：限流的账号（正文里写着「您的限额将在
// 2026-10-30 07:55:44 重置」）在冷却期内不再被路由到，请求落到下一个账号；
// 下一个请求连试都不试它。不可用的账号用固定的 5 分钟；服务成功一次，冷却
// 就没了；冷却落库，重启以后还在。
//
// 断言的是「请求落到了哪个账号」与「库里那一行写了什么」：假上游收到的调用
// 序列必须是 1,2 然后 2，而不是 1,2,1,2。
//
// 末尾还有四条算法上的断言（在本进程里直接跑）：
//   1. 短冷却不能盖掉长冷却；
//   2. 额度见底的窗口说了算（周额度见底就等周窗口，不等 5 小时那个）；
//   3. 额度类的失败取最晚的恢复时间，别的失败取上游说的那个；
//   4. 连接断掉不记账（上游自己说了 retry-after 也不记）：连接被掐断不是
//      「这个账号不能用了」；超时同理，而凭据被拒照旧记 5 分钟。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { startGateway as startHarness, check, finish } from "../shared/harness.ts";
import { simulatedPlatformInput } from "../shared/simulated-platform.ts";

const SERVICE = "/agentfacade.admin.v1.AdminService";
const MODEL = "MiniMax-M3.1-Flash";

/**
 * 测试自己那条连接等锁多久（毫秒）。网关那边的库也是 5 秒（lib/store/index.ts）。
 *
 * 少了它，CI 上会撞「database is locked」：网关刚删完冷却那一行，它的写
 * 事务可能还没完全结束（或者在做检查点），测试紧接着自己写一行就撞上排他
 * 锁。node:sqlite 默认不等待，撞上立刻抛错 —— 本机快，撞不上。
 */
const BUSY_TIMEOUT_MS = 5000;

// 本进程里直接跑几段算法，所以给本进程一个自己的数据目录 —— 跟网关那份、
// 跟真的那份都无关。（网关的子进程各自用自己的目录，这里不传给他们。）
const UNIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-unit-"));
process.env.FACADE_DATA_DIR = UNIT_DIR;

/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

/** 每个账号（token）怎么回答。 */
interface Plan {
  status: number;
  body: unknown;
  /** 流式答复：写完第一帧就断（socket destroy），模拟中途断流。 */
  breakStream?: boolean;
  /** 前几次调用把连接掐了（socket destroy），模拟上游自己断连接。 */
  resetTimes?: number;
}

let plans: Record<string, Plan> = {};
/** 上游被叫过的账号，按先后顺序（只记推理请求）。 */
const calls: string[] = [];

/** 一个像样的 anthropic 答复。 */
function answerBody(text: string): unknown {
  return {
    id: `msg_${Math.random().toString(16).slice(2)}`,
    type: "message",
    role: "assistant",
    model: "minimax-m3.1-flash",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
  };
}

/** 平台按它自己的时区（UTC+8）写的时间：`2026-10-30 07:55:44`。 */
function platformStamp(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

/** 那一行文字解析出来是几点（毫秒）。 */
function parsePlatformStamp(text: string): number {
  return Date.parse(`${text.replace(" ", "T")}+08:00`);
}

/** 限流：正文里写着什么时候重置。 */
function rateLimited(resetAtMs: number): Plan {
  return {
    status: 429,
    body: {
      type: "error",
      error: {
        type: "rate_limit_error",
        message: `您的限额将在 ${platformStamp(resetAtMs)} 重置`,
      },
    },
  };
}

/** 服务挂了。 */
/** 账号级失败：凭据被拒（401）。这个算账号的错，要冷却。 */
function refused(): Plan {
  return {
    status: 401,
    body: { type: "error", error: { type: "api_error", message: "invalid api key" } },
  };
}

/** 一个流式答复的几帧（Anthropic 方言）。 */
function sseFrames(): string {
  return (
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message",' +
    '"role":"assistant","model":"minimax-m3.1-flash","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,' +
    '"delta":{"type":"text_delta","text":"ok"}}\n\n' +
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},' +
    '"usage":{"output_tokens":2}}\n\n' +
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
  );
}

/** 那一帧（第一个事件）—— 断流就是断在它后面。 */
function firstFrame(): string {
  const frames = sseFrames();
  return frames.slice(0, frames.indexOf("\n\n") + 2);
}

const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    // 只有推理请求算数：余额、套餐那些是健康快照问的，不该混进调用序列。
    if (!req.url?.endsWith("/messages")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ base_resp: { status_code: 0 }, model_remains: [] }));
      return;
    }
    const token = String(req.headers.authorization ?? "").replace("Bearer ", "");
    const who = token.replace(/^tok-/, "");
    calls.push(who);
    const plan = plans[who];
    if (!plan) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `没有这个账号：${who}` } }));
      return;
    }
    // 连接被上游掐了：一个字节都没答就断（网关那边看到的是 ECONNRESET）。
    if (plan.resetTimes && plan.resetTimes > 0) {
      plan.resetTimes -= 1;
      req.socket.destroy();
      return;
    }
    // 流式请求答的是帧，不是整块 JSON。
    const raw = Buffer.concat(chunks).toString("utf8");
    let wantsStream = false;
    try {
      wantsStream = JSON.parse(raw || "{}")?.stream === true;
    } catch {
      /* 不是 JSON */
    }
    if (wantsStream) {
      res.writeHead(plan.status, { "content-type": "text/event-stream; charset=utf-8" });
      if (plan.breakStream) {
        // 写完第一帧就断：客户端看到的是「有头有第一帧，然后断了」。
        res.write(firstFrame(), () => {
          setTimeout(() => res.socket?.destroy(), 20);
        });
        return;
      }
      res.end(sseFrames());
      return;
    }
    res.writeHead(plan.status, { "content-type": "application/json" });
    res.end(JSON.stringify(plan.body));
  });
});

await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

interface Gateway {
  base: string;
  token: string;
  log: () => string;
  stop: () => void;
  /** 等网关进程真的退了：之后才能删它的数据目录（Windows 上开着的库删不掉）。 */
  stopAndWait: () => Promise<void>;
  accounts: string[];
  dataDir: string;
}

/**
 * 起一个真的网关，上游只有 MiniMax Code，指向本机的假服务。
 *
 * 账号是两个：凭据直接写进这个测试自己的库 —— 与真的那台机器无关。
 * 同一个数据目录可以再起一个：那是「重启」，冷却得还在。
 */
/** 这个测试自己建的目录：它要跨「重启」活着，所以收尾也归它。 */
const temps: string[] = [];
process.on("exit", () => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

async function startGateway(dataDir?: string): Promise<Gateway> {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-"));
  if (!dataDir) temps.push(dir);
  // 重启时目录是复用的：可能已经被上一次 stop 收走过，补建回来。
  fs.mkdirSync(dir, { recursive: true });
  // 起网关交给共用的 helper：端口被抢就换号重试，失败一定收尾。
  // 同一个数据目录可以再起一次 —— 那就是「重启」，冷却得还在。
  const running = await startHarness({
    dataDir: dir,
    // 目录归这个测试：重启要用同一个，helper 不许删。
    keepDataDir: true,
    env: {
      BENEFITS_DISABLED: "1",
      MINIMAX_BASE_URL: upstreamBase,
      // 健康快照要问余额与套餐：也指到本机的假服务，别碰真的平台。
      MINIMAX_API_BASE: upstreamBase,
      MINIMAX_REGION: "cn",
      // 日志里要看见「为什么换了账号」。
      QODER_LOG_ROUTE: "true",
    },
  });

  const tokenFile = path.join(dir, "admin-token");
  const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
  const gw: Gateway = {
    base: running.base,
    token,
    log: () => running.log(),
    stop: () => running.stop(),
    stopAndWait: () => running.stopAndWait(),
    accounts: [],
    dataDir: dir,
  };

  // No platform rows are seeded at startup: create the row these accounts need.
  const platformMade = await call(gw, "AddPlatform", simulatedPlatformInput("minimax"));
  if (platformMade.body?.platform?.id !== "minimax" && platformMade.body?.code !== "already_exists") {
    throw new Error(`建不了 minimax 的平台行：${JSON.stringify(platformMade.body)}`);
  }
  // 账号与凭据：只在这个测试自己的库里。
  const seed = new DatabaseSync(path.join(dir, "agentfacade.db"), { timeout: BUSY_TIMEOUT_MS });
  const insertSecret = seed.prepare(
    "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
  );
  for (const index of [1, 2]) {
    const made = await call(gw, "AddAccount", { platform: "minimax", alias: `MiniMax ${index}` });
    const id = String(made.body?.id ?? "");
    if (!id) throw new Error(`加不了 MiniMax 的账号：${JSON.stringify(made.body)}`);
    gw.accounts.push(id);
    const now = Date.now();
    insertSecret.run(
      `session:provider:${id}`,
      "session",
      JSON.stringify({
        schemaVersion: 1,
        clientId: "minimax-code",
        audience: "minimax",
        scopes: [],
        region: "cn",
        // 假上游按这个 token 认出是哪个账号。
        accessToken: `tok-${index}`,
        refreshToken: `refresh-${index}`,
        tokenType: "Bearer",
        expiresAtMs: now + 3600_000,
        generation: 1,
        loginAtMs: now,
        refreshedAtMs: now,
      }),
      now,
    );
  }
  seed.close();
  return gw;
}

/** 面板答复的正文：这些用例读得到的那几个字段。 */
interface PanelBody {
  /** 账号行的 id（建账号的答复里）。 */
  id?: string;
  /** 平台行（建平台行的答复里）。 */
  platform?: { id?: string };
  /** 平台已经在那儿时的回话。 */
  code?: string;
  /** 改设置成了没有。 */
  ok?: boolean;
}

/** 打一个面板的方法（Connect over HTTP）。 */
async function call(
  gw: Gateway,
  method: string,
  body: unknown = {},
): Promise<{ status: number; body: PanelBody | null }> {
  const res = await fetch(`${gw.base}${SERVICE}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${gw.token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: PanelBody | null = null;
  try {
    parsed = text ? (JSON.parse(text) as PanelBody) : null;
  } catch {
    // 面板回的不是 JSON（错误页）：正文是原文，字段一个也没有。类型照答复说，
    // 读字段的地方照样读不到，原文留在诊断信息里。
    parsed = text as unknown as PanelBody;
  }
  return { status: res.status, body: parsed };
}

/** 发一个 anthropic 请求（面板那条路：/{上游}/v1/messages）。 */
async function chat(gw: Gateway): Promise<{ status: number; text: string }> {
  const res = await fetch(`${gw.base}/minimax/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 32,
      stream: false,
      messages: [{ role: "user", content: "say ok" }],
    }),
  });
  return { status: res.status, text: await res.text() };
}

/** 发一个流式的 anthropic 请求。 */
async function chatStream(gw: Gateway): Promise<{ status: number; text: string }> {
  const res = await fetch(`${gw.base}/minimax/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 32,
      stream: true,
      messages: [{ role: "user", content: "say ok" }],
    }),
  });
  return { status: res.status, text: await res.text() };
}

/** 库里那一行冷却。 */
function cooldownRow(dataDir: string, providerId: string): { untilMs: number; reason: string } | null {
  // 读同样会被写事务挡住，所以这条连接也要等锁。
  const db = new DatabaseSync(path.join(dataDir, "agentfacade.db"), { timeout: BUSY_TIMEOUT_MS });
  try {
    const row = db
      .prepare("SELECT until_ms, reason FROM cooldown WHERE provider_id = ?")
      .get(providerId) as { until_ms?: number; reason?: string } | undefined;
    if (!row) {
      return null;
    }
    return { untilMs: Number(row.until_ms ?? 0), reason: String(row.reason ?? "") };
  } finally {
    db.close();
  }
}

/** 往库里写一行冷却（测试自己写的，跟网关写的是同一张表）。 */
function writeCooldown(dataDir: string, providerId: string, untilMs: number, reason = "test"): void {
  const db = new DatabaseSync(path.join(dataDir, "agentfacade.db"), { timeout: BUSY_TIMEOUT_MS });
  try {
    db.prepare(
      "INSERT INTO cooldown (provider_id, until_ms, reason, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(provider_id) DO UPDATE SET until_ms = excluded.until_ms, reason = excluded.reason",
    ).run(providerId, untilMs, reason, Date.now());
  } finally {
    db.close();
  }
}

/**
 * 等冷却那一行消失。
 *
 * 清冷却发生在答复交付**之后**（结算只认「流真的结束了」），而客户端看到
 * message_stop 的那一刻，网关可能还在收尾。所以这里给一小段窗口，不能立刻断言：
 * 在慢一点的机器上（CI）那就是一条假红。真出问题（永远不清）照样会超时失败。
 */
async function waitForCooldownGone(dataDir: string, providerId: string, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (cooldownRow(dataDir, providerId) === null) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/* ------------------------------------------------------------------ *
 * 场景
 * ------------------------------------------------------------------ */

console.log("");
console.log("场景一：限流 —— 换到下一个账号，冷却到「重置时间 + 1 分钟」");

{
  const resetAt = Date.now() + 10 * 60_000;
  const resetText = platformStamp(resetAt);
  plans = { 1: rateLimited(resetAt), 2: { status: 200, body: answerBody("second account") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    const policy = await call(gw, "SetPlatformPolicy", {
      platform: "minimax",
      policy: "PROVIDER_POLICY_FALLBACK",
    });
    check("MiniMax Code 能设成降级", policy.body?.ok === true, JSON.stringify(policy.body));

    const first = await chat(gw);
    check("客户端拿到的是成功", first.status === 200, `${first.status} ${first.text.slice(0, 200)}`);
    check("先试第一个，再试第二个", calls.join(",") === "1,2", calls.join(","));

    const second = await chat(gw);
    check("第二个请求也成功了", second.status === 200, `${second.status} ${second.text.slice(0, 200)}`);
    check(
      "第二个请求没有再试第一个账号（它在冷却）",
      calls.join(",") === "1,2,2",
      calls.join(","),
    );

    const row = cooldownRow(gw.dataDir, gw.accounts[0]);
    check("第一个账号有一行冷却", row !== null, JSON.stringify(row));
    const expected = parsePlatformStamp(resetText) + 60_000;
    check(
      "冷却到正文里写的重置时间 + 1 分钟",
      row !== null && Math.abs(row.untilMs - expected) <= 5_000,
      row ? `${row.untilMs} 与 ${expected} 差了 ${row.untilMs - expected}` : "没有那一行",
    );
    check("冷却的理由写下来了", row?.reason === "rate-limit", String(row?.reason));
    check(
      "日志里看得见冷却",
      new RegExp(`cooling down \\(until [^)]+\\), trying ${gw.accounts[1]}`).test(gw.log()),
      gw.log().slice(-600),
    );
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景二：账号级失败（凭据被拒）—— 固定的 5 分钟");

{
  plans = { 1: refused(), 2: { status: 200, body: answerBody("second account") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    const before = Date.now();
    const answered = await chat(gw);
    check("客户端拿到的是成功", answered.status === 200, `${answered.status} ${answered.text.slice(0, 200)}`);
    check("换了账号", calls.join(",") === "1,2", calls.join(","));

    const row = cooldownRow(gw.dataDir, gw.accounts[0]);
    check("第一个账号有一行冷却", row !== null, JSON.stringify(row));
    const expected = before + 5 * 60_000;
    check(
      "冷却是 5 分钟",
      row !== null && Math.abs(row.untilMs - expected) <= 5_000,
      row ? `${row.untilMs} 与 ${expected} 差了 ${row.untilMs - expected}` : "没有那一行",
    );
    check("理由是凭据被拒", row?.reason === "credential", String(row?.reason));
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景三：成功一次，冷却就没了");

{
  plans = { 1: { status: 200, body: answerBody("first account") }, 2: { status: 200, body: answerBody("second") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    // 一行已经过了期的冷却：过期是惰性的，判定的时候比时间就行。
    writeCooldown(gw.dataDir, gw.accounts[0], Date.now() - 1000, "test");
    const answered = await chat(gw);
    check("客户端拿到的是成功", answered.status === 200, `${answered.status} ${answered.text.slice(0, 200)}`);
    check("用的是第一个账号", calls.join(",") === "1", calls.join(","));
    check("冷却那一行没了", cooldownRow(gw.dataDir, gw.accounts[0]) === null, "还在");
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景四：冷却落库 —— 重启以后还在");

{
  const resetAt = Date.now() + 10 * 60_000;
  plans = { 1: rateLimited(resetAt), 2: { status: 200, body: answerBody("second account") } };
  calls.length = 0;

  const gw = await startGateway();
  const dataDir = gw.dataDir;
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    const answered = await chat(gw);
    check("第一个请求换了账号", answered.status === 200 && calls.join(",") === "1,2", calls.join(","));
    check(
      "冷却写进库了",
      cooldownRow(dataDir, gw.accounts[0]) !== null,
      "库里没有那一行",
    );
  } finally {
    await gw.stopAndWait();
  }

  // 重启：同一个数据目录，另一个进程。
  calls.length = 0;
  const again = await startGateway(dataDir);
  try {
    const answered = await chat(again);
    check("重启以后请求还是成功", answered.status === 200, `${answered.status} ${answered.text.slice(0, 200)}`);
    check(
      "重启以后第一个账号仍在冷却（没有再试它）",
      calls.join(",") === "2",
      calls.join(","),
    );
  } finally {
    await again.stopAndWait();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景五：单一策略 —— 冷却的时候直接说，不去打上游");

{
  plans = { 1: { status: 200, body: answerBody("first account") }, 2: { status: 200, body: answerBody("second") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_SINGLE" });
    const until = Date.now() + 7 * 60_000;
    writeCooldown(gw.dataDir, gw.accounts[0], until, "rate-limit");
    const answered = await chat(gw);
    check("客户端拿到的是 503", answered.status === 503, `${answered.status} ${answered.text.slice(0, 200)}`);
    check("提示里说了在冷却", answered.text.includes("冷却"), answered.text.slice(0, 300));
    check("提示里说了到什么时候", answered.text.includes("恢复"), answered.text.slice(0, 300));
    check("没有去打上游", calls.length === 0, calls.join(","));
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景六：流式答复 —— 流完了才算成功，中途断了不记冷却");

{
  // 6a：流正常结束 → 冷却被清掉（成功才清）。
  plans = { 1: { status: 200, body: {} }, 2: { status: 200, body: {} } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    // 一行已经过了期的冷却：流成功一次就该没了。
    writeCooldown(gw.dataDir, gw.accounts[0], Date.now() - 1000, "test");
    const answered = await chatStream(gw);
    check(
      "流正常结束：客户端拿到了答复",
      answered.status === 200 && answered.text.includes("message_stop"),
      `${answered.status} ${answered.text.slice(0, 200)}`,
    );
    check(
      "流正常结束：冷却那一行没了",
      await waitForCooldownGone(gw.dataDir, gw.accounts[0]),
      "还在",
    );

    // 6c：非流式那条路没变（成功清冷却）。
    writeCooldown(gw.dataDir, gw.accounts[0], Date.now() - 1000, "test");
    const plain = await chat(gw);
    check(
      "非流式：成功还是清掉冷却",
      plain.status === 200 && (await waitForCooldownGone(gw.dataDir, gw.accounts[0])),
      `${plain.status} ${plain.text.slice(0, 200)}`,
    );
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

{
  // 6b：流在第一帧之后断了 → 连接断掉不是账号的错：不记冷却，而且原来那行
  //     已经过了期的冷却也不能被清掉（失败不清账）。
  plans = { 1: { status: 200, body: {}, breakStream: true }, 2: { status: 200, body: {} } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    // 一行已经过了期的冷却：断流既不能写新的一行，也不能把它清掉。
    const expired = Date.now() - 1000;
    writeCooldown(gw.dataDir, gw.accounts[0], expired, "test");
    const answered = await chatStream(gw);
    check(
      "断流：客户端看到的是错误事件",
      answered.text.includes("error"),
      `${answered.status} ${answered.text.slice(0, 300)}`,
    );
    const row = cooldownRow(gw.dataDir, gw.accounts[0]);
    check(
      "断流：没有给这个账号记冷却（连接断掉不是账号的错）",
      row !== null && row.untilMs === expired && row.reason === "test",
      JSON.stringify(row),
    );
    await new Promise((r) => setTimeout(r, 200));
    check(
      "断流：日志里写的是「不冷却」",
      /not cooling down/.test(gw.log()),
      gw.log().slice(-600),
    );
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("场景七：连接断掉 —— 不记冷却，紧接着的下一个请求照旧打上游");

{
  // 账号 1 的上游把前三次连接掐了，之后照旧答。账号 2 是好的。
  //
  // 降级下有人可换：账号 1 只被叫三次（首次 + 两档退避），三次都断就换人 ——
  // 不能把一个账号打满 180 秒才轮到下一个。
  plans = {
    1: { status: 200, body: answerBody("first account"), resetTimes: 3 },
    2: { status: 200, body: answerBody("second account") },
  };
  calls.length = 0;

  const gw = await startGateway();
  try {
    await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });

    const first = await chat(gw);
    check(
      "客户端拿到的是成功（降级到了第二个账号）",
      first.status === 200,
      `${first.status} ${first.text.slice(0, 200)}`,
    );
    check(
      "第一个账号被叫了三次就换人（有人可换就不用把它打满）",
      calls.join(",") === "1,1,1,2",
      calls.join(","),
    );

    const row = cooldownRow(gw.dataDir, gw.accounts[0]);
    check("冷却表里没有这个账号的行（连接断掉不记账）", row === null, JSON.stringify(row));

    const second = await chat(gw);
    check("第二个请求也成功了", second.status === 200, `${second.status} ${second.text.slice(0, 200)}`);
    check(
      "第二个请求还是先打第一个账号（它没有被冷却）",
      calls.join(",") === "1,1,1,2,1",
      calls.join(","),
    );
  } finally {
    await gw.stopAndWait();
    fs.rmSync(gw.dataDir, { recursive: true, force: true });
  }
}

console.log("");
console.log("算法：冷却的四条规矩");
{
  const { setCooldown, cooldownUntil } = await import("../../lib/route/cooldown.ts");
  const { cooldownForFailure, planWindowEndsAt } = await import("../../lib/router/account-cooldown.ts");
  const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");
  const { withUpstreamStatus, withCooldownUntil } = await import("../../lib/route/upstream-status.ts");
  const { AuthError } = await import("../../lib/account/credential.ts");

  // 1. 短冷却不能盖掉长冷却。
  const long = Date.now() + 2 * 3600_000;
  setCooldown("acct-long", long, "rate-limit");
  setCooldown("acct-long", Date.now() + 5 * 60_000, "server");
  const until = cooldownUntil("acct-long");
  const db = new DatabaseSync(path.join(UNIT_DIR, "agentfacade.db"), { timeout: BUSY_TIMEOUT_MS });
  const reason = String(
    (db.prepare("SELECT reason FROM cooldown WHERE provider_id = ?").get("acct-long") as { reason?: string } | undefined)
      ?.reason ?? "",
  );
  db.close();
  check(
    "短冷却没有盖掉长冷却（+2h 仍然是 +2h，理由也是长的那条）",
    until !== null && Math.abs(until - long) <= 1000 && reason === "rate-limit",
    `${until} 与 ${long} 差了 ${until === null ? "?" : until - long}，理由 ${reason}`,
  );

  // 2. 见底的窗口说了算：周额度见底就等周窗口，5 小时那个不算。
  const now = Date.now();
  const intervalEnd = now + 5 * 3600_000;
  const weeklyEnd = now + 7 * 24 * 3600_000;
  putHealthSnapshot({
    minimax: {
      "acct-weekly": {
        tokenPlan: {
          windows: [
            {
              model: "general",
              intervalPercent: 100,
              weeklyPercent: 0,
              intervalEndsAt: new Date(intervalEnd).toISOString(),
              weeklyEndsAt: new Date(weeklyEnd).toISOString(),
            },
          ],
        },
      },
    },
  });
  const endsAt = planWindowEndsAt("acct-weekly", now);
  check(
    "周额度见底 → 恢复时间取周窗口结束（不是 5 小时那个）",
    endsAt === weeklyEnd,
    `${endsAt} 与 ${weeklyEnd} 差了 ${endsAt === null ? "?" : endsAt - weeklyEnd}`,
  );

  // 3. 额度类的失败取最晚的恢复时间；别的失败取上游说的那个（短的）。
  const bodyDate = now + 2 * 24 * 3600_000;
  const quotaError = withCooldownUntil(
    withUpstreamStatus(
      new AuthError(`您的限额将在 ${platformStamp(bodyDate)} 重置`, "", 502),
      429,
    ),
    now + 30_000,
  );
  const quotaDecision = cooldownForFailure("acct-quota", quotaError, now);
  check(
    "额度类失败：retry-after 30s 与正文里的重置时间 → 取更晚的那个",
    quotaDecision !== null &&
      quotaDecision.source === "the body" &&
      Math.abs(quotaDecision.untilMs - (parsePlatformStamp(platformStamp(bodyDate)) + 60_000)) <= 1000,
    JSON.stringify(quotaDecision),
  );

  const serverError = withCooldownUntil(
    withUpstreamStatus(new AuthError("上游挂了", "", 502), 500),
    now + 30_000,
  );
  const serverDecision = cooldownForFailure("acct-server", serverError, now);
  // 5xx 不冷却账号：它说的是「这个请求这次没成事」，不是账号不能用了。
  // 冷却的话，同一平台上别的模型会跟着下线，fallback 的第二个目标也被跳过。
  check("上游 5xx → 不冷却账号（哪怕它给了 retry-after）", serverDecision === null, JSON.stringify(serverDecision));

  // 3b. 模型在排队：也不是账号的错。上游把这个模型排进了队列、等过一次仍排不上
  //     —— 账号别的模型现在就能接，记冷却会把它们跟着下线。降不降级由分类说了
  //     算（排队是可降级的），与冷却无关。
  {
    const { QueuedError } = await import("../../lib/qoder/queue.ts");
    const queuedError = new QueuedError(
      "qoder model is still queued after 2 attempts",
      "上游把这个模型排进了队列：等到它给的时间再试，仍在排队（共试了 2 次）。",
      60,
    );
    const queuedDecision = cooldownForFailure("acct-queued", queuedError, now);
    check("模型排队 → 不冷却账号", queuedDecision === null, JSON.stringify(queuedDecision));
  }

  // 4. 连接不是账号的错：一个也不记。上游自己说了 retry-after 也不记 ——
  //    连接被掐断说的是「这一次没成事」，不是「这个账号不能用了」。
  //    超时同理，见下面那段。
  const connectionError = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  const connectionDecision = cooldownForFailure("acct-connection", connectionError, now);
  check(
    "连接类失败 → 不记账（没有冷却）",
    connectionDecision === null,
    JSON.stringify(connectionDecision),
  );

  // 超时不记账：超时说的是「这一条请求等得太久」，不是「这个账号不能用了」。
  // 记冷却会把一个好账号挡在门外好几分钟，而答复照旧是那条超时错误 —— 客户端
  // 自己会重试。
  const timeoutError = Object.assign(new Error("timeout"), { name: "TimeoutError" });
  const timeoutDecision = cooldownForFailure("acct-timeout", timeoutError, now);
  check("超时类失败 → 不记账（没有冷却）", timeoutDecision === null, JSON.stringify(timeoutDecision));

  // 对照组一：凭据被拒照旧记 5 分钟 —— 别把「超时不记」做成了一律不记。
  const refusedError = withUpstreamStatus(new AuthError("凭据被拒", "", 502), 401);
  const refusedDecision = cooldownForFailure("acct-refused", refusedError, now);
  check(
    "凭据被拒 → 照旧记 5 分钟（对照组：不是一律不记）",
    refusedDecision !== null &&
      refusedDecision.reason === "credential" &&
      Math.abs(refusedDecision.untilMs - (now + 5 * 60_000)) <= 1000,
    JSON.stringify(refusedDecision),
  );

  // 上游 5xx（没给 retry-after）同样不冷却账号：账号本身没毛病。
  const plainServerError = withUpstreamStatus(new AuthError("上游挂了", "", 502), 500);
  const plainServerDecision = cooldownForFailure("acct-server-500", plainServerError, now);
  check("上游 5xx（没给 retry-after）→ 也不冷却账号", plainServerDecision === null, JSON.stringify(plainServerDecision));

  const connectionWithRetryAfter = withCooldownUntil(
    Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    now + 40_000,
  );
  const attachedConnectionDecision = cooldownForFailure(
    "acct-connection-retry",
    connectionWithRetryAfter,
    now,
  );
  check(
    "连接类失败但上游说了 40 秒 → 还是不记账",
    attachedConnectionDecision === null,
    JSON.stringify(attachedConnectionDecision),
  );
}

console.log("");
console.log("算法：限流是分钟级的 —— 冷却一分钟，不是一下五分钟");
{
  const { cooldownForFailure } = await import("../../lib/router/account-cooldown.ts");
  const { withUpstreamStatus, withCooldownUntil, withBusinessCode } = await import("../../lib/route/upstream-status.ts");
  const { AuthError } = await import("../../lib/account/credential.ts");
  const now = Date.now();

  // 限流：429 + rate_limit_tpm_exceeded，正文里没有时间。
  const rateError = withBusinessCode(
    withUpstreamStatus(new AuthError("每分钟 token 数超了", "", 429), 429),
    "rate_limit_tpm_exceeded",
  );
  const rateDecision = cooldownForFailure("acct-rate", rateError, now);
  check(
    "限流 → 固定 1 分钟（不是 5 分钟）",
    rateDecision !== null &&
      rateDecision.source === "fixed" &&
      Math.abs(rateDecision.untilMs - (now + 60_000)) <= 1_000,
    JSON.stringify(rateDecision),
  );

  // 限流 + 上游说了 retry-after 20 秒：照它说的来（约 21 秒），不是 1 分钟。
  const rateWithRetry = withCooldownUntil(
    withBusinessCode(
      withUpstreamStatus(new AuthError("每分钟 token 数超了", "", 429), 429),
      "rate_limit_tpm_exceeded",
    ),
    now + 20_000,
  );
  const retryDecision = cooldownForFailure("acct-rate-retry", rateWithRetry, now);
  check(
    "限流但上游说了 20 秒 → 用上游的 20 秒（约 21 秒），不是 60 秒",
    retryDecision !== null &&
      retryDecision.source === "the upstream's answer" &&
      Math.abs(retryDecision.untilMs - (now + 21_000)) <= 1_000,
    JSON.stringify(retryDecision),
  );

  // 对照组：额度用完还是 5 分钟 —— 别被限流那条带着改了。
  const quotaError = withBusinessCode(
    withUpstreamStatus(new AuthError("额度用完了", "", 429), 429),
    "quota_exceeded",
  );
  const quotaDecision = cooldownForFailure("acct-quota-fixed", quotaError, now);
  check(
    "额度用完 → 还是 5 分钟（对照组）",
    quotaDecision !== null &&
      quotaDecision.source === "fixed" &&
      Math.abs(quotaDecision.untilMs - (now + 5 * 60_000)) <= 1_000,
    JSON.stringify(quotaDecision),
  );
}

console.log("");
console.log("回归：测试自己的连接要等锁（CI 上撞过 database is locked）");
{
  // 让 store 把这个库建出来（cooldown 表在里面）。
  const { store } = await import("../../lib/store/index.ts");
  store();
  const dbFile = path.join(UNIT_DIR, "agentfacade.db");

  // 持锁的是另一个线程：主线程写库时是同步阻塞的，锁只能由别处放开。
  const holder = new Worker(
    [
      'const { DatabaseSync } = process.getBuiltinModule("node:sqlite");',
      'const { parentPort } = process.getBuiltinModule("node:worker_threads");',
      `const db = new DatabaseSync(process.env.LOCK_DB, { timeout: ${BUSY_TIMEOUT_MS} });`,
      'db.exec("BEGIN IMMEDIATE");',
      'db.prepare("INSERT INTO cooldown (provider_id, until_ms, reason, updated_at) VALUES (?, ?, ?, ?)")',
      '  .run("lock-holder", Date.now() + 600000, "lock", Date.now());',
      'parentPort.postMessage("locked");',
      "setTimeout(() => {",
      '  db.exec("COMMIT");',
      "  db.close();",
      '  parentPort.postMessage("released");',
      "}, 250);",
    ].join("\n"),
    { eval: true, env: { ...process.env, LOCK_DB: dbFile } },
  );

  const seen: string[] = [];
  let holderError = "";
  holder.on("message", (m: unknown) => {
    seen.push(String(m));
  });
  holder.on("error", (e: unknown) => {
    holderError = String(e);
  });
  const waitFor = async (what: string, ms = 5000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!seen.includes(what)) {
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return true;
  };

  const locked = await waitFor("locked");
  const until = Date.now() + 60_000;
  const started = Date.now();
  let failure: unknown = null;
  try {
    writeCooldown(UNIT_DIR, "waited-while-locked", until, "test");
  } catch (e) {
    failure = e;
  }
  const waited = Date.now() - started;
  // 「没有抛错」不够：还得真的撞上锁等过（不然这条断言什么都没证明）。
  check(
    `锁着的时候写冷却没有抛错（等到了锁释放，${waited}ms）`,
    failure === null && locked && waited >= 100,
    [
      failure instanceof Error ? `${failure.message} ${(failure as { code?: string }).code ?? ""}` : String(failure),
      locked ? "" : "持锁的线程没拿到锁",
      holderError,
    ]
      .filter(Boolean)
      .join(" / "),
  );

  await waitFor("released");
  await holder.terminate();

  const row = cooldownRow(UNIT_DIR, "waited-while-locked");
  check(
    "锁释放之后写进去的那一行是对的",
    row !== null && row.untilMs === until && row.reason === "test",
    JSON.stringify(row),
  );
}

upstream.close();
// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(UNIT_DIR, { recursive: true, force: true });

finish();
