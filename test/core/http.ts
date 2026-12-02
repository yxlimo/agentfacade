// test/core/http.ts — 出站的请求不带浏览器的东西。
//
//   node --experimental-strip-types test/core/http.ts
//
// 离线：本机起一个假服务，不连任何真上游。
//
// 官方客户端的请求里没有浏览器 fetch 加的那些头（sec-fetch-mode、
// accept-language）。网关转发时也不能自己添上：上游按这些头认客户端是谁。
// 调用方给的头要原样送到 —— 网关不替调用方改写请求。

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "http-check-"));

const { cliFetch } = await import("../../lib/core/http.ts");

// A request that goes out the way the official client's does: none of the
// headers a browser's fetch adds.
const seen: Record<string, string | undefined> = {};
const server = http.createServer((req, res) => {
  seen["sec-fetch-mode"] = req.headers["sec-fetch-mode"] as any;
  seen["accept-language"] = req.headers["accept-language"] as any;
  seen["x-custom"] = req.headers["x-custom"] as any;
  res.end("ok");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as any).port;
await cliFetch(`http://127.0.0.1:${port}/`, { headers: { "x-custom": "kept" } });
server.close();

check("the request carries no browser mode", seen["sec-fetch-mode"] === undefined, String(seen["sec-fetch-mode"]));
check("the request carries no browser language", seen["accept-language"] === undefined, String(seen["accept-language"]));
check("the request keeps the headers it was given", seen["x-custom"] === "kept", String(seen["x-custom"]));

finish();
