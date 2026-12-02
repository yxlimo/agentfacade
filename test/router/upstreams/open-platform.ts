// test/router/upstreams/open-platform.ts — Anthropic 兼容的开放平台：上游真的收到什么
//
//   node --experimental-strip-types test/router/upstreams/open-platform.ts
//
// Offline: the upstream is an http server on loopback, no request leaves the machine.
//
// The gateway forwards the client's headers upstream, so the upstream must see
// the client's User-Agent instead of the gateway's own name.
//
// Every assertion reads the headers the fake upstream really got, so a header
// the gateway only "thinks" it sent cannot pass here

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { check, finish, section } from "../../shared/harness.ts";

// the lib modules open the store on import, so the data dir has to point
// somewhere disposable before they load
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "forward-headers-check-"));

const { anthropicPlatformChat } = await import("../../../lib/router/upstreams/open-platform.ts");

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

const platform = { id: "facade-check", label: "FacadeCheck", base, key: KEY };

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
 * Three: the Anthropic dialect, the same two rules
 * ------------------------------------------------------------------ */

section("三、Anthropic 方言：同样两条");

{
  const headers = await capture(() =>
    anthropicPlatformChat(platform, BODY, { "user-agent": "curl/8.5.0" }),
  );
  const ua = headerValue(headers, "user-agent");
  check("上游收到的 user-agent 就是客户端那个", ua === "curl/8.5.0", ua);
  check("那个值里没有网关自己的名字", !ua.includes("buddy"), ua);
}

{
  const headers = await capture(() => anthropicPlatformChat(platform, BODY, {}));
  const ua = headerValue(headers, "user-agent");
  check("网关没有补自己的名字", !ua.includes("buddy"), ua);
}

server.close();

finish();
