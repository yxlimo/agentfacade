// test/router/openai-platform.ts — what the upstream actually receives
//
//   node --experimental-strip-types test/router/openai-platform.ts
//
// Offline: the upstream is an http server on loopback, no request leaves the machine.
//
// The gateway forwards the client's headers upstream, so the upstream must see
// the client's User-Agent instead of the gateway's own name, and the client's
// copy of content-type / authorization must not be able to displace the ones
// the gateway sets for the account's key
//
// Every assertion reads the headers the fake upstream really got, so a header
// the gateway only "thinks" it sent cannot pass here

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { check, finish, section } from "../shared/harness.ts";

// the lib modules open the store on import, so the data dir has to point
// somewhere disposable before they load
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "forward-headers-check-"));

const { openAiPlatformChat } = await import("../../lib/router/openai-platform.ts");

/** The account's inference key. */
const KEY = "sk-test-0123456789abcdefghij"; // privacy:allow — fabricated sample

const BODY: Record<string, unknown> = {
  model: "facade-check",
  messages: [{ role: "user", content: "hi" }],
};

/* ------------------------------------------------------------------ *
 * The fake upstream: record the headers, answer with a small body
 * ------------------------------------------------------------------ */

const received: IncomingHttpHeaders[] = [];

const server = createServer((req, res) => {
  received.push(req.headers);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "fake", choices: [] }));
});

await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", resolve);
});

const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;

const openAiPlatform = { id: "facade-check", label: "FacadeCheck", base, key: KEY };

/**
 * Run one upstream call and hand back the headers that call produced.
 *
 * The count check keeps the assertions honest: without it a call that never
 * reached the server would silently answer with the previous call's headers
 */
async function capture(chat: () => Promise<Response>): Promise<IncomingHttpHeaders> {
  const before = received.length;
  const response = await chat();
  await response.text();
  if (received.length !== before + 1) {
    throw new Error(`the upstream got ${received.length - before} requests, expected 1`);
  }
  return received[received.length - 1];
}

/** The header value as one string, so a duplicated header is visible in the report */
function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name];
  if (value === undefined) {
    return "<absent>";
  }
  return Array.isArray(value) ? value.join(", ") : value;
}

/* ------------------------------------------------------------------ *
 * One: the client's User-Agent reaches the upstream
 * ------------------------------------------------------------------ */

section("一、OpenAI 方言：客户端的 User-Agent 原样到上游");

{
  const headers = await capture(() =>
    openAiPlatformChat(openAiPlatform, BODY, { "user-agent": "curl/8.5.0" }),
  );
  const ua = headerValue(headers, "user-agent");
  check("上游收到的 user-agent 就是客户端那个", ua === "curl/8.5.0", ua);
  check("那个值里没有网关自己的名字", !ua.includes("buddy"), ua);
}

section("二、OpenAI 方言：客户端没发 User-Agent 时网关也不补自己的");
// 键一定在：调用方没给 UA 时 undici 会补一个默认的 `node`。这条钉的是
// 「网关没有把自己的名字塞进去」，不是「这个头不存在」。
{
  const headers = await capture(() => openAiPlatformChat(openAiPlatform, BODY, {}));
  const ua = headerValue(headers, "user-agent");
  check("网关没有补自己的名字", !ua.includes("buddy"), ua);
}

section("四、客户端那份 content-type / authorization 顶不掉网关自己的");

{
  const headers = await capture(() =>
    openAiPlatformChat(openAiPlatform, BODY, {
      "content-type": "text/plain",
      authorization: "Bearer CLIENT-SENT",
    }),
  );
  check(
    "上游收到的 content-type 是 application/json",
    headerValue(headers, "content-type") === "application/json",
    headerValue(headers, "content-type"),
  );
  check(
    "上游收到的 authorization 是账号那把 key",
    headerValue(headers, "authorization") === `Bearer ${KEY}`,
    headerValue(headers, "authorization"),
  );
}

server.close();
/* ------------------------------------------------------------------ *
 * The two errors the caller gets before a request can be answered
 * ------------------------------------------------------------------ */

const { AuthError } = await import("../../lib/account/credential.ts");

/** 把服务绑在一个空端口上，返回内核给的号：不预占再放掉，免掉那半秒空窗。 */
async function listenOn(target: Server, host = "127.0.0.1"): Promise<number> {
  await new Promise<void>((resolve) => target.listen(0, host, resolve));
  return (target.address() as AddressInfo).port;
}

section("三、开放平台的推理：账号上没有推理 key");

let caught: InstanceType<typeof AuthError> | null = null;
try {
  await openAiPlatformChat(
    { id: "sensenova", label: "SenseNova", base: "http://127.0.0.1:1/v1", key: "" },
    { model: "x" },
  );
} catch (e) {
  caught = e as InstanceType<typeof AuthError>;
}
check("没有推理 key 就报错", caught instanceof AuthError, String(caught));
check(
  "错误里说的是没有 key",
  String(caught?.message).includes("no inference key"),
  String(caught?.message),
);
check("提示里说的是平台的名字", String(caught?.hint).includes("SenseNova"), String(caught?.hint));

section("五、开放平台的推理：上游答 401");

// 401 特判：这一轮把它从两个 transport 搬到了 openai-platform.ts，
// 搬完得有人看着。
const rejecting = createServer((_req, res) => {
  res.writeHead(401, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "invalid api key" } }));
});
const REJECT_PORT = await listenOn(rejecting);

let rejected: InstanceType<typeof AuthError> | null = null;
try {
  await openAiPlatformChat(
    {
      id: "sensenova",
      label: "SenseNova",
      base: `http://127.0.0.1:${REJECT_PORT}/v1`,
      key: "sk-not-accepted",
    },
    { model: "x" },
  );
} catch (e) {
  rejected = e as InstanceType<typeof AuthError>;
}
check("上游答 401 就报错", rejected instanceof AuthError, String(rejected));
check("客户端拿到的是 502", rejected?.status === 502, String(rejected?.status));
check(
  "提示里说的是 401",
  String(rejected?.hint).includes("HTTP 401"),
  String(rejected?.hint),
);
check(
  "提示里说的是平台的名字",
  String(rejected?.hint).includes("SenseNova"),
  String(rejected?.hint),
);
rejecting.close();


finish();
