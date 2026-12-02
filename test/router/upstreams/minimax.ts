// test/router/upstreams/minimax.ts — MiniMax Code 的 429 会不会让网关换账号。
//
//   node --experimental-strip-types test/router/upstreams/minimax.ts
//
// 离线：假上游是本机的 http 服务，一个真请求都不发出去，不花任何额度。
//
// 覆盖的是 2026-10-27 的那个 bug：平台的拒绝（429 + 业务码）原先在
// underPolicy 外面判断，策略只看得见异常、看不见 Response，所以 429 从来没
// 触发过降级 —— 面板上还显示「剩 2%」，实际 Token Plan 已经 0 了，请求却
// 死在第一个账号上。
//
// 断言的是「请求落到了哪个账号」：第一个账号被拒之后必须换下一个。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, finish, startGateway as startHarness, type Gateway as HarnessGateway } from "../../shared/harness.ts";
import { simulatedPlatformInput } from "../../shared/simulated-platform.ts";
import os from "node:os";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-fallback-check-"));

const SERVICE = "/agentfacade.admin.v1.AdminService";
const MODEL = "MiniMax-M3.1-Flash";


/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

/** 每个账号（token）怎么回答。 */
interface Plan {
  status: number;
  body: unknown;
}

let plans: Record<string, Plan> = {};
/** 上游被叫过的账号，按先后顺序。 */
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

/** 平台用完套餐时的回答（真上游就是这个形状，码在正文末尾）。 */
function planExhausted(): Plan {
  return {
    status: 429,
    body: {
      type: "error",
      error: {
        type: "rate_limit_error",
        message:
          "当前已达到 Token Plan 用量上限。为避免调用中断，请升级 Token Plan 套餐，或购买积分补充用量并开启积分自动消耗。 (2067)",
      },
    },
  };
}

const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const token = String(req.headers.authorization ?? "").replace("Bearer ", "");
    const who = token.replace(/^tok-/, "");
    calls.push(who);
    const plan = plans[who];
    if (!plan) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `没有这个账号：${who}` } }));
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

interface Gateway extends HarnessGateway {
  token: string;
  accounts: string[];
}

/**
 * 起一个真的网关，上游只有 MiniMax Code，指向本机的假服务。
 *
 * 账号是两个：第一个的套餐用完了（429 + 2067），第二个还能用。凭据直接写进
 * 这个测试自己的库 —— 与真的那台机器无关。
 *
 * 起网关这件事交给共用的 helper：端口被抢就换号重试，退出时一定收尾。
 */
async function startGateway(): Promise<Gateway> {
  const gw = await startHarness({
    env: {
      MINIMAX_BASE_URL: upstreamBase,
      MINIMAX_REGION: "cn",
      // 日志里要看见「为什么换了账号」。
      QODER_LOG_ROUTE: "true",
    },
  });
  const tokenFile = path.join(gw.dataDir, "admin-token");
  const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
  const local: Gateway = { ...gw, token, accounts: [] };

  const seed = new DatabaseSync(path.join(gw.dataDir, "agentfacade.db"));
  seed.exec("PRAGMA busy_timeout = 5000");
  const insertSecret = seed.prepare(
    "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
  );
  // No platform rows are seeded at startup: create the row these accounts need.
  const platformMade = await call(local, "AddPlatform", simulatedPlatformInput("minimax"));
  if (platformMade.body?.platform?.id !== "minimax" && platformMade.body?.code !== "already_exists") {
    throw new Error(`建不了 minimax 的平台行：${JSON.stringify(platformMade.body)}`);
  }
  for (const index of [1, 2]) {
    const made = await call(local, "AddAccount", { platform: "minimax", alias: `MiniMax ${index}` });
    const id = String(made.body?.id ?? "");
    if (!id) throw new Error(`加不了 MiniMax 的账号：${JSON.stringify(made.body)}`);
    local.accounts.push(id);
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
  return local;
}

/** 面板方法的答复（这里用到的就这几格）。 */
interface PanelBody {
  id?: string;
  code?: string;
  ok?: boolean;
  platform?: { id?: string };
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
    // 面板没有回 JSON：这一格读不出字段，调用方拿它当「没有这一格」。
    parsed = null;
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

/* ------------------------------------------------------------------ *
 * 场景
 * ------------------------------------------------------------------ */

console.log("");
console.log("场景一：降级 —— 第一个账号的套餐用完了，换到第二个");

{
  plans = { 1: planExhausted(), 2: { status: 200, body: answerBody("second account") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    const policy = await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_FALLBACK" });
    check("MiniMax Code 能设成降级", policy.body?.ok === true, JSON.stringify(policy.body));

    const answered = await chat(gw);
    check("客户端拿到的是成功", answered.status === 200, `${answered.status} ${answered.text.slice(0, 200)}`);
    check("第一个账号被叫过", calls.includes("1"), calls.join(","));
    check("第二个账号也被叫过（说明换了人）", calls.includes("2"), calls.join(","));
    check("先试第一个，再试第二个", calls.join(",") === "1,2", calls.join(","));
    check("答案来自第二个账号", answered.text.includes("second account"), answered.text.slice(0, 200));
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景二：单一 —— 同样的失败，不换账号（控制组）");

{
  plans = { 1: planExhausted(), 2: { status: 200, body: answerBody("second account") } };
  calls.length = 0;

  const gw = await startGateway();
  try {
    const policy = await call(gw, "SetPlatformPolicy", { platform: "minimax", policy: "PROVIDER_POLICY_SINGLE" });
    check("能设回单一", policy.body?.ok === true, JSON.stringify(policy.body));

    const answered = await chat(gw);
    check("客户端拿到的是失败", answered.status !== 200, `${answered.status} ${answered.text.slice(0, 200)}`);
    check("只试了第一个账号", calls.join(",") === "1", calls.join(","));
    check("错误里带着上游的码", answered.text.includes("2067"), answered.text.slice(0, 200));
  } finally {
    gw.stop();
  }
}

upstream.close();

finish();
