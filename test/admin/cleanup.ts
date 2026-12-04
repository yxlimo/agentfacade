// test/admin/cleanup.ts — 这一轮清理的自测。
//
//   node --experimental-strip-types test/admin/cleanup.ts
//
// 离线：不碰真上游，不发真请求，不花额度。
//
// 覆盖这一轮改掉的两件事：
//
//   1. kind 注册表里的 label（模拟端在人前的名字）；
//   2. 路由层写进用量表的是模拟端的名字，不是上游的 id —— 这一条是真的发一次
//      请求、读数据库里那一行。
//
// 按主体挪走的断言：用量行本身归 test/store/usage.ts，平台那一半归
// test/platform/platforms.ts，模型目录的缓存归 test/router/catalog-cache.ts，
// 开放平台推理的两种错误归 test/router/openai-platform.ts。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startGateway as startHarness, type Gateway as HarnessGateway, check, section, finish } from "../shared/harness.ts";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-check-"));
process.env.FACADE_DATA_DIR = tmp;

/**
 * 把服务绑到一个空端口上，返回真正的号。
 *
 * 不要「先 listen(0) 拿个号再关掉、然后拿那个号去绑」——这中间有半秒的空窗，
 * 别的测试（或者别的进程）会抢走它。直接绑在 0 上，内核给的号就是它占着的号。
 */
async function listenOn(server: http.Server, host = "127.0.0.1"): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as any).port;
}


/* ------------------------------------------------------------------ *
 * 一、kind 注册表里的名字
 * ------------------------------------------------------------------ */

section("kind 注册表里的 label");

await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");

check("Qoder 的 label 是 Qoder", kindOf("qoder")?.label === "Qoder", String(kindOf("qoder")?.label));
check(
  "WorkBuddy 的 label 是 WorkBuddy",
  kindOf("workbuddy")?.label === "WorkBuddy",
  String(kindOf("workbuddy")?.label),
);
check(
  "MiniMax Code 与七牛云是两个名字",
  kindOf("minimax")?.label !== kindOf("qiniu")?.label,
  `${kindOf("minimax")?.label} / ${kindOf("qiniu")?.label}`,
);

/* ------------------------------------------------------------------ *
 * 二、路由层写进用量表的是 label，不是上游 id
 * ------------------------------------------------------------------ */

// 「自己写进去再读回来」那一路（test/store/usage.ts）证明不了路由层写的是哪一样。
// 这里真的起一个网关，让它把一条请求发到 qoder-cn（中国区），然后读
// 数据库里那一行：client 那一列必须是「Qoder」，不能是上游的 id
// 「qoder-cn」。

section("路由层写进用量表的是模拟端的名字");

const ROUTER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-router-"));

/**
 * 假的中国区上游。
 *
 * 中国区说的是老协议：帧是 `data:{"body":"<json>"}`，body 里面是 OpenAI
 * 的 chunk。这里答两帧：一帧带内容，一帧带 usage。
 */
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (body: unknown) =>
      res.write(
        `data:${JSON.stringify({
          headers: { "Content-Type": ["application/json"] },
          body: JSON.stringify(body),
          statusCodeValue: 200,
          statusCode: "OK",
        })}\n\n`,
      );
    frame({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "gmodel",
      choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }],
    });
    frame({
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      created: 1700000000,
      model: "gmodel",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });
    res.end();
  });
});
const UPSTREAM_PORT = await listenOn(upstream);

// 假会话：qoder-cn 的那一行。
const seeded = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "test/shared/fake-sessions.ts"],
  {
    cwd: ROOT,
    env: { ...process.env, FACADE_DATA_DIR: ROUTER_DIR, TEST_UPSTREAMS: "qoder-cn" },
    encoding: "utf8",
  },
);
if (seeded.status !== 0) {
  throw new Error(`the dummy session could not be written: ${seeded.stderr}`);
}

// 起网关交给共用的 helper：端口被抢就换号重试，退出时一定收尾。
const gw: HarnessGateway = await startHarness({
  dataDir: ROUTER_DIR,
  cleanupDataDir: true,
  env: {
    BENEFITS_DISABLED: "1",
    // 中国区上游指到本机的假上游：一个字都不出机器。
    QODER_CN_INFER_BASE: `http://127.0.0.1:${UPSTREAM_PORT}`,
    QODER_CN_OPENAPI_BASE: `http://127.0.0.1:${UPSTREAM_PORT}`,
  },
});
const BASE = gw.base;

// 面板的令牌：启动不再插行，所以先用面板给 qoder-cn 加一个账号（新账号就是
// 开着的），再让面板把它打开。
const adminToken = fs.readFileSync(path.join(ROUTER_DIR, "admin-token"), "utf8").trim();
const made = await fetch(`${BASE}/agentfacade.admin.v1.AdminService/AddAccount`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
  body: JSON.stringify({ platform: "qoder-cn", alias: "测试 Qoder CN" }),
}).then((r) => r.json().catch(() => null));
check("qoder-cn 的账号加出来了", typeof made?.id === "string" && Boolean(made.id), JSON.stringify(made));
const switched = await fetch(`${BASE}/agentfacade.admin.v1.AdminService/SetAccountEnabled`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
  body: JSON.stringify({ accountId: String(made?.id ?? ""), enabled: true }),
}).then((r) => r.json().catch(() => null));
check("qoder-cn 打开了", switched?.ok === true, JSON.stringify(switched));

const answered = await fetch(`${BASE}/qoder-cn/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({
    model: "glm-5.3",
    max_tokens: 32,
    messages: [{ role: "user", content: "say ok" }],
  }),
});
const answerBody = await answered.text();
check("请求走通了", answered.status === 200, `HTTP ${answered.status} ${answerBody.slice(0, 160)}`);

// 读数据库里那一行：client 必须是「Qoder」，upstream_id 是「qoder-cn」。
const routerDb = new DatabaseSync(path.join(ROUTER_DIR, "agentfacade.db"), { readOnly: true });
const rows = routerDb
  .prepare("SELECT upstream_id, client FROM usage_event ORDER BY id DESC LIMIT 5")
  .all() as any[];
routerDb.close();

const row = rows.find((r) => r.upstream_id === "qoder-cn");
check("用量表里有一行 qoder-cn 的", Boolean(row), JSON.stringify(rows));
check("那一行的 client 是 Qoder（不是上游 id）", row?.client === "Qoder", JSON.stringify(row));
check("那一行的 upstream_id 是 qoder-cn", row?.upstream_id === "qoder-cn", JSON.stringify(row));
check(
  "两列不一样：模拟端的名字与上游的 id 是两回事",
  row?.client !== row?.upstream_id,
  `${row?.client} vs ${row?.upstream_id}`,
);

gw.stop();
upstream.close();


/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
