// test/provider-policy-e2e-check.ts — 改策略 → 立刻生效 → 请求落到预期账号。
//
//   node --experimental-strip-types test/provider-policy-e2e-check.ts
//
// 离线：平台与推理端点都是本机的假服务，不碰真平台，不花额度。
//
// 网关是真的：起一个真的 router-proxy.ts，用面板那条接口（Connect）改策略，
// 再用面板那条路发一个请求，看它落到哪个账号。断言的是「请求落到哪里」与
// 「失败时是什么错误」，不是「进程没崩」。
//
// 覆盖：
//   1. 单一：第一个账号接不了，不换（只试了一个账号）。
//   2. 降级：第一个账号没钱（402），换到下一个账号。
//   3. 余额到期优先：先用赠金最先到期的那个账号，不换。
//   4. 改策略立刻生效：同一个网关里改一次策略，下一个请求就换人了（不重启）。
//   5. 降级不是什么都换：请求本身的问题（400）不换账号。
//   6. 面板那一层的边界：这一类上游不支持的策略被拒；上游带回来的新策略。
//   7. 面板上改策略 → 立刻生效 → 请求落到预期账号（真浏览器点面板；
//      面板没构建时这一段跳过，用 REQUIRE_BROWSER=1 让它变成失败）。

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { check, finish, startGateway as startHarness } from "../shared/harness.ts";
import { simulatedPlatformInput } from "../shared/simulated-platform.ts";
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "provider-policy-e2e-check-"));

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICE = "/agentfacade.admin.v1.AdminService";
const MODEL = "deepseek-v4.1-flash-1017";


/** 账号 id 里可能有正则的元字符，拼进正则前先转义。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 网关里那些账号的 id（按建出来的先后排）。断言用它们，别写死 id。 */
function accountIds(gw: Gateway): string[] {
  const ids = gw.accounts ?? [];
  if (ids.length < 2) throw new Error(`账号 id 不齐：${ids.join(",")}`);
  return ids;
}


/* ------------------------------------------------------------------ *
 * 假平台与假推理端点
 * ------------------------------------------------------------------ */

/** 一个账号（租户）在假平台上的样子。 */
interface TenantPlan {
  /** 钱包里还有多少。0 就是没钱。 */
  available: number;
  /** 赠金还有多少。 */
  gift: number;
  /** 赠金什么时候到期 —— 「余额到期优先」看的就是它。 */
  expiry: string;
  /** 推理端点怎么回答。 */
  inference: { status: number; body: unknown };
}

/** 每个租户怎么表现。改这里就是改假平台的样子。 */
let plans: Record<number, TenantPlan> = {};

/** 推理端点被叫了几次，叫的是哪个租户。 */
const inferenceCalls: number[] = [];

/** 租户从 cookie 里认出来：登录时拿到的会话带着租户号。 */
function tenantOfCookie(headers: http.IncomingHttpHeaders): number {
  const cookie = String(headers.cookie ?? "");
  const hit = /tr_session=tr_session_(\d+)/.exec(cookie);
  return hit ? Number(hit[1]) : 0;
}

/** 租户从账号里认出来（登录时）。 */
function tenantOfAccount(account: unknown): number {
  const digits = String(account ?? "").replace(/\D/g, "");
  return digits ? Number(digits.slice(-2)) : 0;
}

/** 一份 OpenAI 方言的答复。 */
function answerBody(tenant: number): unknown {
  return {
    id: `chatcmpl-fake-${tenant}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: MODEL,
    choices: [
      { index: 0, message: { role: "assistant", content: `ok from tenant ${tenant}` }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
}

const platform = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = req.url ?? "";
    const text = Buffer.concat(chunks).toString();
    const send = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data }));
    };

    // 登录：拿一组账号密码换一个会话 cookie。租户号在账号里。
    if (url.startsWith("/api/auth/login")) {
      let account: unknown = "";
      try {
        account = JSON.parse(text || "{}").account;
      } catch {
        /* 不是 JSON */
      }
      const tenant = tenantOfAccount(account);
      const plan = plans[tenant];
      if (!plan) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "假平台：这个账号没有租户" }));
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": [`tr_session=tr_session_${tenant}; Path=/`, `tr_csrf=csrf_${tenant}; Path=/`],
      });
      res.end(JSON.stringify({ code: 0, data: { user: { id: `u${tenant}`, name: `租户 ${tenant}` } } }));
      return;
    }

    const tenant = tenantOfCookie(req.headers);
    const plan = plans[tenant];
    if (!plan) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "假平台：这个会话没有租户" }));
      return;
    }

    // 钱包：还有多少钱。
    if (url.startsWith("/api/wallet/summary")) {
      send(200, {
        currency: "CNY",
        availableBalanceCny: plan.available,
        giftAvailableCny: plan.gift,
        rechargeBalanceCny: 0,
        giftTotalCny: plan.gift,
        giftStatus: "ACTIVE",
        asOf: new Date().toISOString(),
      });
      return;
    }
    // 赠金：什么时候到期。
    if (url.startsWith("/api/wallet/expiring-credits")) {
      send(200, {
        list: [
          {
            id: `lot-${tenant}`,
            source: "GIFT",
            sourceLabel: "赠金",
            remainingCny: plan.gift,
            expiresAt: plan.expiry,
            status: "ACTIVE",
          },
        ],
        summary: { expiringBalanceCny: plan.gift, nextExpiryAt: plan.expiry },
      });
      return;
    }
    // key：网关在没有 key 的时候会来要一把。假平台给一把假的。
    if (url.startsWith("/api/api-keys")) {
      send(200, { list: [] });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "NOT_FOUND", message: `假平台没有这个接口：${url}` }));
  });
});

const inference = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    // 钱包那几个接口也在这一台上：迁移后的行只有一个地址（行上地址既是推理端
    // 点，额度也跟着它走），而测试里钱包会话在假平台那边 —— 原样转发过去。
    if ((req.url ?? "").startsWith("/api/")) {
      const upstream = await fetch(`${platformBase}${req.url}`, {
        method: req.method,
        headers: { cookie: String(req.headers.cookie ?? ""), "content-type": "application/json" },
        body: Buffer.concat(chunks).length ? Buffer.concat(chunks) : undefined,
      }).catch(() => null);
      if (upstream) {
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        res.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "BAD_GATEWAY", message: "假平台转发失败" }));
      return;
    }
    const key = String(req.headers.authorization ?? "").replace("Bearer ", "");
    const hit = /tenant_(\d+)/.exec(key);
    const tenant = hit ? Number(hit[1]) : 0;
    const plan = plans[tenant];
    // 只记聊天请求：目录拉取（/models）也带同一把 key，混进来会污染「落到了
    // 哪个账号」的断言（迁移后行上有 key，启动时就会拉一次目录）。
    if ((req.url ?? "").includes("/chat/completions")) inferenceCalls.push(tenant);
    if (!plan) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "INTERNAL_ERROR", message: `假推理端点：没有租户 ${tenant}` }));
      return;
    }
    res.writeHead(plan.inference.status, { "content-type": "application/json" });
    res.end(JSON.stringify(plan.inference.body));
  });
});

await new Promise<void>((resolve) => platform.listen(0, "127.0.0.1", resolve));
await new Promise<void>((resolve) => inference.listen(0, "127.0.0.1", resolve));
const platformBase = `http://127.0.0.1:${(platform.address() as { port: number }).port}`;
const inferenceBase = `http://127.0.0.1:${(inference.address() as { port: number }).port}`;

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

interface Gateway {
  base: string;
  token: string;
  /** 网关的日志（用来断言「为什么换了账号」）。 */
  log: () => string;
  stop: () => void;
  /** 中转站那三个账号的 id，按建出来的先后排。 */
  accounts?: string[];
}

/**
 * 起一个真的网关。
 *
 * 上游只留中转站，其余全关；平台与推理端点都指着本机的假服务。数据目录是
 * 临时的，数据库里的东西（策略、会话、租户）都在里面，与真的那台机器无关。
 */
async function startGateway(expiryFirst = false): Promise<Gateway> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-e2e-"));
  // 起网关交给共用的 helper：端口被抢就换号重试，失败一定收尾。
  const running = await startHarness({
    dataDir,
    // 目录是临时的：收尾归 helper（stop 时连目录一起删）。
    cleanupDataDir: true,
    env: {
      // 路由日志：策略与租户都打出来，断言「为什么换了账号」有据可查。
      QODER_LOG_ROUTE: "true",
      // 上游的开关不在环境里了：它在数据库的 provider.enabled 上。
      // 其余上游默认就是关的（一条请求也不发出去），中转站在下面打开。
      // 中转站：两个租户。第三个也配上（.env 里有一个真的），但它没钱，
      // 所以永远轮不到它 —— 测试里也不该有真凭据。
      TOKENRHYTHM_API_BASE: platformBase,
      TOKENRHYTHM_INFER_BASE: `${inferenceBase}/v1`,
      // 账号不再从环境变量来：醒来之后按面板的做法给每个账号建一行，凭据写进库。
      // （原来那 THREE 组 TOKEN_RHYTHM_<n>_* 已经退场。）
    },
  });

  const tokenFile = path.join(dataDir, "admin-token");
  const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
  const gw: Gateway = {
    base: running.base,
    token,
    log: () => running.log(),
    stop: () => running.stop(),
  };
  // Simulated clients are no longer seeded at startup: build the qoder row the
  // panel policy checks below need.
  const qoderRow = await call(gw, "AddPlatform", simulatedPlatformInput("qoder"));
  if (qoderRow.body?.platform?.id !== "qoder") {
    throw new Error(`建不了 qoder 的平台行：${JSON.stringify(qoderRow.body)}`);
  }
  // 中转站的账号：一个账号一个钱包。三个账号，第三个没钱（测试里也不该有真
  // 凭据）。凭据挂在账号行上，直接写这个测试自己的库 —— 一个真请求都不发。
  const seed = new DatabaseSync(path.join(dataDir, "agentfacade.db"));
  seed.exec("PRAGMA busy_timeout = 5000");
  const insertSecret = seed.prepare(
    "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
  );
  // 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：中转站那一行，
  // 测试自己写进网关那个库。
  seed
    .prepare(
      "INSERT OR IGNORE INTO platform " +
        "(id, label, base_url, models, kind, region, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, '', ?, ?)",
    )
    .run(
      "tokenrhythm",
      "TokenRhythm",
      `${inferenceBase}/v1`,
      // 目录是上游那一份：路由要先有目录才接请求（这一行空着的话，请求会被
      // 「目录还没拿到」挡掉，测的就不是换租户了）。
      JSON.stringify({ items: ["deepseek-v4.1-flash-1017"], traits: {}, fetchedAt: 0 }),
      // 迁移后的形状：kind=openai（额度插件按地址认）。
      "openai",
      Date.now(),
      Date.now(),
    );
  // 余额到期优先不在 kind 声明的面板选项里（openai 只声明了单一与降级）：
  // 面板设不了，这里直接把策略值写进库 —— 路由认这个值（它是一等策略，
  // provider-selection 自己分派），场景六验的就是这一层真的接上了。
  if (expiryFirst) {
    seed
      .prepare(
        "INSERT INTO platform_policy (platform, policy, updated_at) VALUES ('tokenrhythm', 'expiry_first', ?) " +
          "ON CONFLICT(platform) DO UPDATE SET policy = 'expiry_first', updated_at = excluded.updated_at",
      )
      .run(Date.now());
  }
  const accounts: string[] = [];
  for (const index of [1, 2, 3]) {
    const made = await call(gw, "AddAccount", { platform: "tokenrhythm", alias: `中转站 ${index}` });
    const id = String(made.body?.id ?? "");
    if (!id) throw new Error(`加不了中转站的账号：${JSON.stringify(made.body)}`);
    accounts.push(id);
    // 推理 key 在迁移后的位置（:key）；:account 里那份登录记录留给钱包插件
    // （读余额要用它登录假平台）。
    insertSecret.run(
      `key:provider:${id}:key`,
      "key",
      JSON.stringify({ apiKey: `sk_tr_tenant_${index}` }),
      Date.now(),
    );
    insertSecret.run(
      `key:provider:${id}:account`,
      "account",
      JSON.stringify({
        account: `1900000000${index}`,
        password: `pw${index}`,
        apiKey: `sk_tr_tenant_${index}`,
      }),
      Date.now(),
    );
  }
  seed.close();
  gw.accounts = accounts;
  return gw;
}

/** 面板答复里一个上游那一行（ListUpstreams 的）。 */
interface UpstreamRow {
  id?: string;
  /** 这个上游的生效策略。 */
  policy?: string;
}

/** 面板答复里一个账号的额度那一行（GetBalance 的）。 */
interface QuotaRow {
  balance?: { availableCny?: number };
}

/** 面板答复的正文：这些用例读得到的那几个字段。 */
interface PanelBody {
  /** 账号行的 id（建账号的答复里）。 */
  id?: string;
  /** 平台行（建平台行的答复里）。 */
  platform?: { id?: string };
  /** 上游列表。 */
  upstreams?: UpstreamRow[];
  /** 每个账号一条的额度。 */
  quotas?: QuotaRow[];
  /** 改设置成了没有。 */
  ok?: boolean;
  /** 改设置时面板给的那句话。 */
  message?: string;
}

/** 聊天答复的正文：这些用例读得到的那几个字段。 */
interface ChatBody {
  choices?: { message?: { content?: string } }[];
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

/** 改一个上游的生效策略 —— 面板上那一下就是它。 */
async function setPolicy(
  gw: Gateway,
  platform: string,
  policy: string,
): Promise<{ status: number; body: PanelBody | null }> {
  return call(gw, "SetPlatformPolicy", { platform, policy });
}

/** 上游列表里那一条的策略。 */
async function policyOf(gw: Gateway, upstreamId: string): Promise<string> {
  const res = await call(gw, "ListUpstreams");
  const row = (res.body?.upstreams ?? []).find((u) => u.id === upstreamId);
  return String(row?.policy ?? "");
}

/**
 * 等额度快照里有钱包的那几份。
 *
 * 余额到期优先读的是插件报进快照的那份余额；测试把定时器关了，这里用 /health
 * 触发一轮后台刷新，等它落进快照。
 */
async function waitWalletSnapshot(gw: Gateway, accounts: number): Promise<void> {
  for (let i = 0; i < 150; i++) {
    // GetBalance 指名平台时同步刷那几个账号的额度（落进快照），答复里带着
    // 每个账号的余额 —— 数齐了就是快照备好了。
    const res = await call(gw, "GetBalance", { upstreamId: "tokenrhythm" });
    if (i === 2) console.error("BAL:", JSON.stringify(res.body).slice(0, 800));
    const rows = res.body?.quotas ?? [];
    const funded = rows.filter((one) => Number(one?.balance?.availableCny ?? 0) > 0);
    if (funded.length >= accounts) {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("额度快照里始终没有钱包的那几份");
}

/** 发一个请求（面板那条路：/{上游}/v1/chat/completions）。 */
async function chat(gw: Gateway): Promise<{ status: number; body: ChatBody | null; text: string }> {
  const res = await fetch(`${gw.base}/tokenrhythm/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 32,
      stream: false,
      messages: [{ role: "user", content: "say ok" }],
    }),
  });
  const text = await res.text();
  let parsed: ChatBody | null = null;
  try {
    parsed = text ? (JSON.parse(text) as ChatBody) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text };
}

/** 推理端点被叫过的租户。 */
const calledTenants = (): number[] => inferenceCalls.slice();

/* ------------------------------------------------------------------ *
 * 场景
 * ------------------------------------------------------------------ */

/** 一个有钱、推理端点答 200 的租户。 */
function richTenant(expiry: string): TenantPlan {
  return {
    available: 18,
    gift: 18,
    expiry,
    inference: { status: 200, body: answerBody(0) },
  };
}

console.log("");
console.log("场景一：单一 —— 第一个账号接不了，不换");

{
  // 租户 1 的推理端点挂（500），租户 2 是好的。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = { status: 500, body: { code: "INTERNAL_ERROR", message: "假上游挂了" } };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = { status: 200, body: answerBody(2) };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway();
  try {
    check("上游的默认策略是单一", (await policyOf(gw, "tokenrhythm")) === "PROVIDER_POLICY_SINGLE", await policyOf(gw, "tokenrhythm"));

    const res = await chat(gw);
    check("客户端拿到的是网关的 5xx", res.status >= 500, String(res.status));
    check("错误里说的是上游的 500", res.text.includes("500"), res.text.slice(0, 200));
    // 重试预算会让同一个账号被打多次（5xx 可重试）：「只试了一个账号」说的是
    // 账号，不是次数。
    check("只试了一个账号", new Set(calledTenants()).size === 1 && calledTenants()[0] === 1, calledTenants().join(","));
    check("没有换到第二个账号", !calledTenants().includes(2), calledTenants().join(","));
    check("日志里说的是「不换」", gw.log().includes("not switching"), gw.log().slice(-400));
    check("日志里没有「试下一个」", !gw.log().includes("trying tenant-2"), gw.log().slice(-400));

    console.log("");
    console.log("场景二：改策略立刻生效（同一个网关，不重启）");

    const set = await setPolicy(gw, "tokenrhythm", "PROVIDER_POLICY_FALLBACK");
    check("策略改成了降级", set.body?.ok === true && String(set.body?.message).includes("降级"), JSON.stringify(set.body));
    check("上游带回来的策略是降级", (await policyOf(gw, "tokenrhythm")) === "PROVIDER_POLICY_FALLBACK", await policyOf(gw, "tokenrhythm"));

    inferenceCalls.length = 0;
    const after = await chat(gw);
    check(
      "改完策略，下一个请求就换人了（先 1 后 2）",
      calledTenants()[0] === 1 && calledTenants()[calledTenants().length - 1] === 2,
      calledTenants().join(","),
    );
    check("客户端拿到了答复", after.status === 200, `${after.status} ${after.text.slice(0, 200)}`);
    check("答复是第二个账号给的", String(after.body?.choices?.[0]?.message?.content ?? "").includes("tenant 2"), after.text.slice(0, 200));
    check(
      "日志里说了为什么换",
      new RegExp(
        `account=${escapeRegExp(accountIds(gw)[0])} cannot serve it \\([^)]*\\), ` +
          `trying ${escapeRegExp(accountIds(gw)[1])}`,
      ).test(gw.log()),
      gw.log().slice(-400),
    );

    console.log("");
    console.log("场景三：改回单一，立刻又不换了");

    const back = await setPolicy(gw, "tokenrhythm", "PROVIDER_POLICY_SINGLE");
    check("策略改回了单一", back.body?.ok === true, JSON.stringify(back.body));
    inferenceCalls.length = 0;
    const again = await chat(gw);
    // 5xx 可重试：同一账号会被打多次，断言落在账号层面。
    check("只试了一个账号", new Set(calledTenants()).size === 1 && calledTenants()[0] === 1, calledTenants().join(","));
    check("客户端拿到的是网关的 5xx", again.status >= 500, String(again.status));

    console.log("");
    console.log("场景四：不存在的上游被拒");

    // 余额到期优先是通用策略（白名单只在 lib/platform/platforms.ts 一处决定），任何
    // 已知平台都能选它；被拒的是根本没有这个平台。
    const qoderExpiry = await setPolicy(gw, "qoder", "PROVIDER_POLICY_EXPIRY_FIRST");
    check("qoder 也收余额到期优先", qoderExpiry.body?.ok === true, JSON.stringify(qoderExpiry.body));
    const unknown = await setPolicy(gw, "no-such-upstream", "PROVIDER_POLICY_SINGLE");
    check("没有这个上游也拒收", unknown.body?.ok === false, JSON.stringify(unknown.body));
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景五：降级 —— 第一个账号没钱，换到下一个");

{
  // 租户 1 没钱（平台自己的 402），租户 2 是好的。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = {
    status: 402,
    body: { code: "INSUFFICIENT_BALANCE", message: "账户余额不足，请充值后重试。", traceId: "trace_fake_402" },
  };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = { status: 200, body: answerBody(2) };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway();
  try {
    const set = await setPolicy(gw, "tokenrhythm", "PROVIDER_POLICY_FALLBACK");
    check("策略改成了降级", set.body?.ok === true, JSON.stringify(set.body));

    const res = await chat(gw);
    check("先试了没钱的那个账号", calledTenants().includes(1), calledTenants().join(","));
    check("换到了第二个账号", calledTenants().includes(2), calledTenants().join(","));
    check("客户端拿到了答复", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
    check("答复是第二个账号给的", String(res.body?.choices?.[0]?.message?.content ?? "").includes("tenant 2"), res.text.slice(0, 200));
    check(
      "日志里说了是没钱所以换",
      new RegExp(
        `account=${escapeRegExp(accountIds(gw)[0])} cannot serve it ` +
          `\\([^)]*(no-balance|quota)[^)]*\\), trying ${escapeRegExp(accountIds(gw)[1])}`,
      ).test(gw.log()),
      gw.log().slice(-600),
    );
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景六：余额到期优先 —— 先用赠金最先到期的那个账号");

{
  // 租户 2 的赠金先到期：它不是第一个租户，单一策略不会选它。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = { status: 200, body: answerBody(1) };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = { status: 200, body: answerBody(2) };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway(true);
  try {
    check("库里的策略是余额到期优先", (await policyOf(gw, "tokenrhythm")) === "PROVIDER_POLICY_EXPIRY_FIRST", await policyOf(gw, "tokenrhythm"));
    await waitWalletSnapshot(gw, 2);
    inferenceCalls.length = 0;

    const res = await chat(gw);
    check("用的是赠金先到期的那个账号", calledTenants().join(",") === "2", calledTenants().join(","));
    check("没有试第一个账号", !calledTenants().includes(1), calledTenants().join(","));
    check("客户端拿到了答复", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
    check("答复是第二个账号给的", String(res.body?.choices?.[0]?.message?.content ?? "").includes("tenant 2"), res.text.slice(0, 200));
    // 通用方言那条路的路由日志不带 policy 字样（那一句是厂商 transport 的，
    // 随 kind 退场了）：验的是它走的就是 openai 那条路、且账号选对了（上面）。
    check("路由日志走的是通用方言那条路", gw.log().includes("[ROUTE] openai model="), gw.log().slice(-400));
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景六之二：余额到期优先 —— 那个账号没钱时，换下一个（钩子）");

{
  // 租户 2 的赠金先到期，所以它先上；但它没钱（平台 402），
  // 于是钩子重新扫描余额，换下一个账户接手。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = { status: 200, body: answerBody(1) };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = {
    status: 402,
    body: { code: "INSUFFICIENT_BALANCE", message: "账户余额不足，请充值后重试。", traceId: "trace_fake_402" },
  };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway(true);
  try {
    check("库里的策略是余额到期优先", (await policyOf(gw, "tokenrhythm")) === "PROVIDER_POLICY_EXPIRY_FIRST", await policyOf(gw, "tokenrhythm"));
    await waitWalletSnapshot(gw, 2);
    inferenceCalls.length = 0;

    const res = await chat(gw);
    check("先试的是赠金先到期的那个账号", calledTenants().join(",") === "2,1", calledTenants().join(","));
    check("客户端拿到了答复", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
    check("答复是另一个账号给的", String(res.body?.choices?.[0]?.message?.content ?? "").includes("tenant 1"), res.text.slice(0, 200));
    check(
      "日志里说了余额不足所以重新扫描",
      new RegExp(
        `account=${escapeRegExp(accountIds(gw)[1])} cannot serve it \\([^)]*no-balance[^)]*\\)`,
      ).test(gw.log()),
      gw.log().slice(-600),
    );
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景七：降级不是什么都换 —— 请求本身的问题不换账号");

{
  // 租户 1 说这个请求不对（400），换个账号也是这个错。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = {
    status: 400,
    body: { error: { code: "invalid_request_error", message: "参数错" } },
  };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = { status: 200, body: answerBody(2) };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway();
  try {
    const set = await setPolicy(gw, "tokenrhythm", "PROVIDER_POLICY_FALLBACK");
    check("策略改成了降级", set.body?.ok === true, JSON.stringify(set.body));

    const res = await chat(gw);
    // 400 是请求本身的问题：不重试、也不换账号 —— 只有一次。
    check("只试了一个账号", calledTenants().join(",") === "1", calledTenants().join(","));
    check("没有换到第二个账号", !calledTenants().includes(2), calledTenants().join(","));
    check("客户端拿到的是网关的 5xx", res.status >= 500, String(res.status));
    check("错误里说的是上游的 400", res.text.includes("400"), res.text.slice(0, 200));
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景八：面板上改策略 → 立刻生效 → 请求落到预期账号");

/* ------------------------------------------------------------------ *
 * 面板（真浏览器）
 * ------------------------------------------------------------------ */

/** 跑一条 agent-browser 命令。 */
function ab(session: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("agent-browser", ["--session", session, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (c: Buffer) => {
      out += c.toString();
    });
    child.stderr?.on("data", (c: Buffer) => {
      out += c.toString();
    });
    child.on("error", (e) => resolve({ code: 127, out: String(e) }));
    child.on("close", (code) => resolve({ code: code ?? 0, out }));
  });
}

/** 面板刷新的时候元素会短暂不在：多试几次。 */
async function abRetry(
  session: string,
  args: string[],
  times: number,
): Promise<{ code: number; out: string }> {
  let last = { code: 1, out: "" };
  for (let i = 0; i < times; i++) {
    last = await ab(session, args);
    if (last.code === 0) {
      return last;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return last;
}

const panelBuilt = fs.existsSync(path.join(ROOT, "web/dist/index.html"));
// 这一段要点真界面，靠 `agent-browser` 这个命令。它不在每台机器上（CI 就没有），
// 所以允许显式跳过：SKIP_BROWSER=1。REQUIRE_BROWSER=1 优先，跳过了就算失败。
const browserSkipped = process.env.SKIP_BROWSER === "1";
const browserSession = `policy-e2e-${process.pid}`;

if (panelBuilt && !browserSkipped) {
  // 租户 1 的推理端点挂（500），租户 2 是好的：改成降级之后请求就该落到租户 2。
  const tenant1 = richTenant("2026-11-20T00:00:00.000Z");
  tenant1.inference = { status: 500, body: { code: "INTERNAL_ERROR", message: "假上游挂了" } };
  const tenant2 = richTenant("2026-11-19T00:00:00.000Z");
  tenant2.inference = { status: 200, body: answerBody(2) };
  plans = { 1: tenant1, 2: tenant2 };
  inferenceCalls.length = 0;

  const gw = await startGateway();
  try {
    const opened = await ab(browserSession, ["open", `${gw.base}/admin/`]);
    check("面板打开了", opened.code === 0, opened.out.slice(-200));
    await ab(browserSession, ["wait", "--text", "输入面板令牌"]);
    await ab(browserSession, ["fill", "#admin-token", gw.token]);
    const entered = await ab(browserSession, ["find", "role", "button", "click", "--name", "进入面板"]);
    check("用令牌进得去面板", entered.code === 0, entered.out.slice(-200));
    await ab(browserSession, ["wait", "--text", "网关现在的状态"]);

    const upstreams = await ab(browserSession, ["open", `${gw.base}/admin/upstreams`]);
    check("上游页打开了", upstreams.code === 0, upstreams.out.slice(-200));
    await ab(browserSession, ["wait", "--text", "上游"]);

    const expanded = await ab(browserSession, [
      "find", "role", "button", "click", "--name", "展开 tokenrhythm 的账号与凭据",
    ]);
    check("展开了中转站那一行", expanded.code === 0, expanded.out.slice(-200));

    const openedSelect = await ab(browserSession, ["find", "role", "combobox", "click", "--name", "生效策略（tokenrhythm）"]);
    check("策略选择器点开了", openedSelect.code === 0, openedSelect.out.slice(-200));
    const picked = await ab(browserSession, ["find", "role", "option", "click", "--name", "降级"]);
    check("选了「降级」", picked.code === 0, picked.out.slice(-200));
    const toasted = await ab(browserSession, ["wait", "--text", "策略已改为降级"]);
    check("面板说策略已改为降级", toasted.code === 0, toasted.out.slice(-200));

    const shown = await abRetry(browserSession, ["find", "role", "combobox", "text", "--name", "生效策略（tokenrhythm）"], 5);
    check("面板上显示的是降级", shown.out.includes("降级"), shown.out.slice(-200));
    check("服务端也记下了降级", (await policyOf(gw, "tokenrhythm")) === "PROVIDER_POLICY_FALLBACK", await policyOf(gw, "tokenrhythm"));

    // 面板改完，下一个请求就该换人。
    const res = await chat(gw);
    check(
      "改完策略，下一个请求换到了第二个账号",
      calledTenants()[0] === 1 && calledTenants()[calledTenants().length - 1] === 2,
      calledTenants().join(","),
    );
    check("客户端拿到了答复", res.status === 200, `${res.status} ${res.text.slice(0, 200)}`);
    check("答复是第二个账号给的", String(res.body?.choices?.[0]?.message?.content ?? "").includes("tenant 2"), res.text.slice(0, 200));
  } finally {
    gw.stop();
    await ab(browserSession, ["close"]);
  }
} else {
  const why = browserSkipped
    ? "SKIP_BROWSER=1，面板这一段跳过了（要跑它就别设这个变量，机子上还得有 agent-browser）。"
    : "面板没构建（web/dist/index.html 不在）。先 cd web && pnpm build。";
  if (process.env.REQUIRE_BROWSER === "1") {
    check("面板这一段跑了", false, why);
  } else {
    console.log(`  --  ${why} 这一段没跑。`);
  }
}

platform.close();
inference.close();

finish();
