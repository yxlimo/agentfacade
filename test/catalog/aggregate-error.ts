// test/catalog/aggregate-error.ts — 聚合路由：给客户端看哪一个错。
//
//   node --experimental-strip-types test/catalog/aggregate-error.ts
//
// 离线：假上游是本机的 http 服务，一个真请求都不发出去，不花任何额度。
//
// 根路由后面有多个 target 时，客户端看到的是哪一个错？不该是最后一个：
// 前面那个可能是「这个账号没额度」，最后那个是「这个上游没有这个模型」——
// 客户端拿到后者就会去改模型名，而真正该做的是等额度恢复。
//
//   503（额度/冷却/凭据） > 其它 5xx > 4xx，同一档里取第一个。
//
// 还有一件：几个目标都失败的时候，提示里要把每个目标各自的原因说出来 ——
// 只给一个笼统的错，客户端不知道该等哪一个。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startGateway as startHarness, type Gateway as HarnessGateway, check, finish } from "../shared/harness.ts";
import { legacyErrorFrame, legacyQueueMessage } from "../shared/legacy-wire.ts";
import { simulatedPlatformInput } from "../shared/simulated-platform.ts";

import os from "node:os";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "aggregate-error-check-"));
const SERVICE = "/agentfacade.admin.v1.AdminService";
/** 假上游对它答 400（这个上游没有这个模型）。 */
const MODEL_A = "MiniMax-M3.1-Flash";
/** 假上游对它答 404。 */
const MODEL_B = "MiniMax-M3";
/** 假上游对它答 502（上游挂了）。 */
const MODEL_BROKEN = "deepseek-v4-pro";


/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

/** 每个模型怎么答（MiniMax 那个上游）：测试自己改，场景之间换。 */
let minimaxPlans: Record<string, { status: number; body: unknown }> = {};

/** Qoder 那个上游是不是挂了（502）：场景自己改。 */
let qoderBroken = false;

const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: { model?: string } = {};
    try {
      body = JSON.parse(raw);
    } catch {
      /* not JSON */
    }
    const url = req.url ?? "";
    const json = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (url.includes("/agent_chat_generation")) {
      // 这个场景：上游自己挂了（502）。
      if (qoderBroken) {
        json(502, { error: { message: "upstream exploded", type: "api_error" } });
        return;
      }
      // Qoder：模型在排队。老协议把这个放在 200 的流里（第一帧就是错误帧），
      // 网关试满次数后报 503。
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(legacyErrorFrame(legacyQueueMessage(1)));
      return;
    }
    if (url.includes("/messages")) {
      const model = String(body.model ?? "");
      // 场景自己定的答法：比如「这个模型额度用完了」。
      const planned = minimaxPlans[model];
      if (planned) {
        json(planned.status, planned.body);
        return;
      }
      if (model === MODEL_B) {
        json(404, { type: "error", error: { type: "invalid_request_error", message: "model-B-missing" } });
        return;
      }
      json(400, { type: "error", error: { type: "invalid_request_error", message: "model-A-missing" } });
      return;
    }
    // 别的路径（面板要的那些）：这个自测不用它们。
    json(404, { error: { message: "not a route the test uses" } });
  });
});

await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamAddress = upstream.address();
const upstreamBase = `http://127.0.0.1:${typeof upstreamAddress === "object" && upstreamAddress ? upstreamAddress.port : 0}`;

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

interface Gateway extends HarnessGateway {
  token: string;
}

/**
 * 起一个真的网关，上游指着本机的假服务。
 *
 * 起网关这件事交给共用的 helper：端口被抢就换号重试，退出时一定收尾。
 */
async function startGateway(): Promise<Gateway> {
  const gw = await startHarness({
    env: {
      MINIMAX_BASE_URL: upstreamBase,
      MINIMAX_API_BASE: upstreamBase,
      MINIMAX_REGION: "cn",
      QODER_GLOBAL_LEGACY_BASE: upstreamBase,
      QODER_GLOBAL_OPENAPI_BASE: upstreamBase,
      // 上游说在排队时网关会等它说的秒数再试一次。自测不真等。
      QODER_LEGACY_RETRY_MS: "10",
    },
  });
  const tokenFile = path.join(gw.dataDir, "admin-token");
  const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";

  // 两个账号：一个 MiniMax Code（答 400），一个 Qoder（上游说在排队）。
  const seed = new DatabaseSync(path.join(gw.dataDir, "agentfacade.db"));
  seed.exec("PRAGMA busy_timeout = 5000");
  const insertSecret = seed.prepare(
    "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
  );
  const now = Date.now();
  const local: Gateway = { ...gw, token };

  // No platform rows are seeded at startup: create the rows these accounts need.
  for (const id of ["minimax", "qoder"]) {
    const made = await call(local, "AddPlatform", simulatedPlatformInput(id));
    if (made.body?.platform?.id !== id) throw new Error(`建不了 ${id} 的平台行：${JSON.stringify(made.body)}`);
  }
  const minimax = await call(local, "AddAccount", { platform: "minimax", alias: "MiniMax" });
  const minimaxId = String(minimax.body?.id ?? "");
  check("MiniMax 的账号建出来了", Boolean(minimaxId), JSON.stringify(minimax.body));
  insertSecret.run(
    `session:provider:${minimaxId}`,
    "session",
    JSON.stringify({
      schemaVersion: 1,
      clientId: "minimax-code",
      audience: "minimax",
      scopes: [],
      region: "cn",
      accessToken: "tok-1",
      refreshToken: "refresh-1",
      tokenType: "Bearer",
      expiresAtMs: now + 3600_000,
      generation: 1,
      loginAtMs: now,
      refreshedAtMs: now,
    }),
    now,
  );

  const qoder = await call(local, "AddAccount", { platform: "qoder", alias: "Qoder" });
  const qoderId = String(qoder.body?.id ?? "");
  check("Qoder 的账号建出来了", Boolean(qoderId), JSON.stringify(qoder.body));
  insertSecret.run(
    `session:provider:${qoderId}`,
    "session",
    JSON.stringify({
      schemaVersion: 1,
      region: "global",
      clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
      accessToken: "dt-test-token",
      refreshToken: "drt-test-token",
      userId: "test-user",
      expiresAtMs: now + 365 * 24 * 3600 * 1000,
      refreshExpiresAtMs: now + 365 * 24 * 3600 * 1000,
      machineId: "test-machine",
      machineToken: "test-machine-token",
      machineType: "test",
      generation: 1,
      loginAtMs: now,
      refreshedAtMs: now,
    }),
    now,
  );
  seed.close();
  return local;
}

/** 面板答复的正文：这些用例读得到的那几个字段。 */
interface PanelBody {
  /** 账号行的 id（建账号的答复里）。 */
  id?: string;
  /** 平台行（建平台行的答复里）。 */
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
    // 面板回的不是 JSON（错误页）：正文是原文，字段一个也没有。类型照答复说，
    // 读字段的地方照样读不到，原文留在诊断信息里。
    parsed = text as unknown as PanelBody;
  }
  return { status: res.status, body: parsed };
}

/** 打根路由：模型名是发布出来的那个。 */
async function ask(gw: Gateway, model: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${gw.base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model,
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
console.log("场景一：排队与 400 —— 客户端拿到的是排队那个（429，过一会儿再来）");

{
  const gw = await startGateway();
  try {
    const saved = await call(gw, "SavePublishedModel", {
      model: {
        id: "pub-mixed",
        displayName: "混着的",
        enabled: true,
        strategy: "fallback",
        targets: [
          // 权重大的先试：Qoder 在排队（等过一次仍是排队 → 网关报 429）。
          { groupName: "qoder", upstreamModel: "glm-5.3", weight: 2, enabled: true },
          // MiniMax 说没有这个模型（400）。
          { groupName: "minimax", upstreamModel: MODEL_A, weight: 1, enabled: true },
        ],
      },
    });
    check("发布模型成功了", saved.status === 200 && Boolean(saved.body?.id), JSON.stringify(saved.body));

    const answered = await ask(gw, "pub-mixed");
    check("客户端拿到 429（过一会儿再来）", answered.status === 429, `${answered.status} ${answered.text.slice(0, 200)}`);
    check(
      "错的是排队那个（429），不是没有这个模型（400）",
      !answered.text.includes("model-A-missing"),
      answered.text.slice(0, 300),
    );
    // 两个目标都失败了，所以提示里有汇总。汇总那一层是写给客户端的：分类的
    // kind 是内部词（queued、request），不能原样让客户端看到。
    // 只看汇总那几行：错误信封的 message 是另一层（不在这一条的范围里）。
    const summary = answered.text.slice(answered.text.indexOf("都失败了"));
    check(
      "汇总里说的是「排队」，不是 kind 原值 queued",
      summary.includes("排队") && !summary.includes("queued"),
      summary,
    );
    check(
      "汇总里那个 400 说的是「请求本身有问题」",
      summary.includes("请求本身有问题"),
      summary,
    );
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景二：两个都是 4xx —— 客户端拿到第一个的错");

{
  const gw = await startGateway();
  try {
    const saved = await call(gw, "SavePublishedModel", {
      model: {
        id: "pub-both",
        displayName: "两个 4xx",
        enabled: true,
        strategy: "fallback",
        targets: [
          // 先试的这个答 400。
          { groupName: "minimax", upstreamModel: MODEL_A, weight: 2, enabled: true },
          // 后试的这个答 404。
          { groupName: "minimax", upstreamModel: MODEL_B, weight: 1, enabled: true },
        ],
      },
    });
    check("发布模型成功了", saved.status === 200 && Boolean(saved.body?.id), JSON.stringify(saved.body));

    const answered = await ask(gw, "pub-both");
    check("客户端拿到 4xx", answered.status === 400, `${answered.status} ${answered.text.slice(0, 200)}`);
    check(
      "是第一个 target 的错",
      answered.text.includes("model-A-missing"),
      answered.text.slice(0, 300),
    );
    check(
      "不是最后一个 target 的错",
      !answered.text.includes("model-B-missing"),
      answered.text.slice(0, 300),
    );
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景三：两个目标都失败 —— 提示里把每个目标的原因都说出来");

{
  const gw = await startGateway();
  try {
    const saved = await call(gw, "SavePublishedModel", {
      model: {
        id: "pub-two-reasons",
        displayName: "两个原因",
        enabled: true,
        strategy: "fallback",
        targets: [
          // 先试的这个额度用完（429）。
          { groupName: "minimax", upstreamModel: MODEL_B, weight: 2, enabled: true },
          // 后试的这个上游挂了（502）。
          { groupName: "qoder", upstreamModel: MODEL_BROKEN, weight: 1, enabled: true },
        ],
      },
    });
    check("发布模型成功了", saved.status === 200 && Boolean(saved.body?.id), JSON.stringify(saved.body));
    // 这个模型答 429：额度用完（业务码 2053）。
    minimaxPlans = {
      [MODEL_B]: {
        status: 429,
        body: { type: "error", error: { type: "api_error", message: "积分不够了 (2053)" } },
      },
    };
    // Qoder 那个上游答 502：它挂了。
    qoderBroken = true;

    const answered = await ask(gw, "pub-two-reasons");
    check("客户端拿到的是错误", answered.status >= 400, `${answered.status} ${answered.text.slice(0, 200)}`);
    check(
      "提示里说了两个上游都失败了",
      answered.text.includes("都失败了"),
      answered.text.slice(0, 400),
    );
    check(
      "提示里说了第一个目标：额度用完",
      answered.text.includes(`minimax/${MODEL_B}`) && answered.text.includes("额度用完"),
      answered.text.slice(0, 600),
    );
    check(
      "提示里说了第二个目标：上游出错（带上游自己的状态）",
      answered.text.includes(`qoder/${MODEL_BROKEN}`) && answered.text.includes("上游出错（HTTP 502）"),
      answered.text.slice(0, 600),
    );
    // 汇总那一层是写给客户端的，内部词（quota、server、rate-limit）不能漏出去。
    const summary = answered.text.slice(answered.text.indexOf("都失败了"));
    check(
      "汇总里没有内部 kind 词",
      !["quota", "server", "rate-limit", "queued", "no-balance", "HTTP 429 429"].some((word) =>
        summary.includes(word),
      ),
      summary,
    );
  } finally {
    gw.stop();
  }
}

console.log("");
console.log("场景四：只有一个目标失败 —— 提示里不挂汇总");

{
  minimaxPlans = {};
  qoderBroken = false;
  const gw = await startGateway();
  try {
    const saved = await call(gw, "SavePublishedModel", {
      model: {
        id: "pub-one",
        displayName: "一个目标",
        enabled: true,
        strategy: "fallback",
        targets: [{ groupName: "minimax", upstreamModel: MODEL_A, weight: 1, enabled: true }],
      },
    });
    check("发布模型成功了", saved.status === 200 && Boolean(saved.body?.id), JSON.stringify(saved.body));

    const answered = await ask(gw, "pub-one");
    check("客户端拿到的是 400", answered.status === 400, `${answered.status} ${answered.text.slice(0, 200)}`);
    check(
      "提示里没有「都失败了」那种汇总",
      !answered.text.includes("都失败了"),
      answered.text.slice(0, 300),
    );
  } finally {
    gw.stop();
  }
}

upstream.close();

finish();
