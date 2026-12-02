// test/router/handle/usage.ts — 流中途静默之后：用量表要记失败，不能记成 200 的成功
//
//   node --experimental-strip-types test/router/handle/usage.ts
//
// 离线：开放平台指向本机的假上游，一个真请求都不发出去。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, section, finish } from "../../shared/harness.ts";
import type Koa from "koa";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "handle-usage-idle-"));
process.env.FACADE_DATA_DIR = tmp;
// 中途静默要在一个小窗口内触发：两道闸在模块求值时各读一次。
process.env.ROUTER_STREAM_IDLE_MS = "150";
process.env.ROUTER_FIRST_FRAME_MS = "400";

/** 一个最小的 Koa 上下文：handle() 要用到的那几样。 */
function fakeCtx(res: http.ServerResponse): Koa.Context {
  const ctx = {
    res,
    status: 200,
    respond: true,
    set(headers: Record<string, string>) {
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    },
  };
  let body: unknown;
  Object.defineProperty(ctx, "body", {
    get: () => body,
    set: (value: unknown) => {
      body = value;
      if (ctx.respond === false) return;
      if (res.headersSent || res.writableEnded) return;
      res.statusCode = ctx.status;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify(value));
    },
  });
  return ctx as unknown as Koa.Context;
}

section("流中途静默之后：用量表要记失败，不能记成 200 的成功");

// 这一条走完整的路由与记账链：开放平台指向本机假上游，上游吐一帧就再也不说话。
// 与前面几段直接调 deliver 不同，这里要看的是 callUpstream 写进 usage_event 的那一行。
/** 这个假上游一共被叫了几次：第二次走「工具在途」的剧本。 */
let idleRequests = 0;
const idleUpstream = http.createServer((req, res) => {
  if (!req.url?.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  // 请求正文要读掉：不然 'end' 不会来。
  req.resume();
  req.on("end", () => {
    // 第二次请求走另一种剧本：正文之后再来一个工具开局帧，参数一个字节都不来。
    idleRequests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-idle",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }],
      })}\n\n`,
    );
    if (idleRequests > 1) {
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-idle",
          object: "chat.completion.chunk",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_idle", type: "function", function: { name: "read", arguments: "" } }],
              },
            },
          ],
        })}\n\n`,
      );
    }
    // 故意不 res.end()：剩余的字节由中途那个上限收尾。
  });
});
await new Promise<void>((resolve) => idleUpstream.listen(0, "127.0.0.1", resolve));
const idlePort = (idleUpstream.address() as { port: number }).port;

const { createOpenPlatform, syncPlatformModels } = await import("../../../lib/platform/open-platforms.ts");
const { addAccount } = await import("../../../lib/platform/providers.ts");
const { writeOpenPlatformKey } = await import("../../../lib/upstream/open-platform-credentials.ts");
const { handle } = await import("../../../lib/router/handle.ts");
const { closeStore } = await import("../../../lib/store/index.ts");

const idleModel = "idle-open-model";
const madePlatform = createOpenPlatform({
  id: "idle-open",
  label: "Idle Fake",
  baseUrl: `http://127.0.0.1:${idlePort}/v1`,
});
check("假开放平台建好了", madePlatform.ok === true, madePlatform.message);
syncPlatformModels("idle-open", [idleModel]);
const madeAccount = addAccount({ platform: "idle-open" });
check("假账号建好了", madeAccount.ok === true && typeof madeAccount.id === "string", madeAccount.message);
if (madeAccount.ok && madeAccount.id) writeOpenPlatformKey(madeAccount.id, "sk-idle-fake"); // privacy:allow — 编造的样例

/** 每次请求收工时叫一个：等它的人各自挂一个。 */
const routeWaiters: Array<() => void> = [];
const routeServer = http.createServer(async (_req, res) => {
  const ctx = fakeCtx(res) as Parameters<typeof handle>[0];
  ctx.request = {
    body: {
      model: idleModel,
      stream: true,
      messages: [{ role: "user", content: "hello" }],
    },
    headers: {},
  } as Parameters<typeof handle>[0]["request"];
  try {
    await handle(ctx, "openai", "idle-open");
  } finally {
    routeWaiters.shift()?.();
  }
});
await new Promise<void>((resolve) => routeServer.listen(0, "127.0.0.1", resolve));
const routePort = (routeServer.address() as { port: number }).port;
const clientDone = new Promise<void>((resolve) => {
  const req = http.request({ port: routePort, host: "127.0.0.1", path: "/", method: "POST" }, (r) => {
    r.resume();
    r.on("end", resolve);
    r.on("close", resolve);
    r.on("error", resolve);
  });
  req.on("error", resolve);
  req.end("{}");
});
const firstRouteDone = new Promise<void>((resolve) => routeWaiters.push(resolve));
await Promise.race([firstRouteDone, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
await Promise.race([clientDone, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);

const usageDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
type IdleUsageRow = {
  ok: number;
  status: number;
  error: string;
  upstream_id: string;
  agent_model: string;
};
const usageRows = usageDb
  .prepare(
    "SELECT ok, status, error, upstream_id, agent_model FROM usage_event " +
      "WHERE upstream_id = ? AND agent_model = ? ORDER BY id DESC",
  )
  .all("idle-open", idleModel) as IdleUsageRow[];
const tableHead =
  usageRows.length === 1
    ? []
    : (usageDb.prepare("SELECT * FROM usage_event ORDER BY id DESC LIMIT 5").all() as Record<string, unknown>[]);
usageDb.close();
check(
  "用量表里恰好一条属于这次请求的记录",
  usageRows.length === 1,
  JSON.stringify({ matched: usageRows, tableHead }),
);
const usageRow = usageRows[0];
check("这条没记成成功", usageRow?.ok === 0, String(usageRow?.ok));
check("状态是 504（超时），不是 500", usageRow?.status === 504, String(usageRow?.status));
check("原因说清了是流中途静默", String(usageRow?.error).includes("sent nothing"), String(usageRow?.error));
check("原因不是选路停下来的壳", !String(usageRow?.error).includes("the selection stopped"), String(usageRow?.error));

// 同一条链上的另一种失败：工具帧已经到客户端，之后又静默。
// 记账那一行必须是「失败 + 504」：可重试的超时，不是「上游挂了」。
{
  const secondRouteDone = new Promise<void>((resolve) => routeWaiters.push(resolve));
  const secondClientDone = new Promise<void>((resolve) => {
    const req = http.request({ port: routePort, host: "127.0.0.1", path: "/", method: "POST" }, (r) => {
      r.resume();
      r.on("end", resolve);
      r.on("close", resolve);
      r.on("error", resolve);
    });
    req.on("error", resolve);
    req.end("{}");
  });
  await Promise.race([secondRouteDone, new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
  await Promise.race([secondClientDone, new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);

  const toolDb = new DatabaseSync(path.join(tmp, "agentfacade.db"), { readOnly: true });
  const toolRows = toolDb
    .prepare("SELECT ok, status, error FROM usage_event WHERE upstream_id = ? AND agent_model = ? ORDER BY id DESC")
    .all("idle-open", idleModel) as IdleUsageRow[];
  toolDb.close();
  const toolRow = toolRows[0];
  check("工具在途静默也记了一条（连上前面那条共两条）", toolRows.length === 2, `${toolRows.length} 条`);
  check("工具在途静默没记成成功", toolRow?.ok === 0, String(toolRow?.ok));
  check("工具在途静默记的是 504（超时），不是 500", toolRow?.status === 504, String(toolRow?.status));
  check("工具帧之后静默的原因也是流中途静默", String(toolRow?.error).includes("sent nothing"), String(toolRow?.error));
}

routeServer.closeAllConnections?.();
routeServer.close();
idleUpstream.closeAllConnections?.();
idleUpstream.close();
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });
finish();
