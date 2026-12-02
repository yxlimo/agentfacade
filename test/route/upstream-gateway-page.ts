// test/route/upstream-gateway-page.ts — an HTML gateway page is not an API answer.
//
//   node --experimental-strip-types test/route/upstream-gateway-page.ts
//
// Offline: no upstream is contacted, no quota is spent.
//
// What this pins down: detection — a content type or an HTML opening in the
// first 200 bytes means the upstream answered with a web page; a 200 answer and
// a JSON error are not gateway pages.
//
// The rest of the gateway-page story (the ZCode transport, classification and
// retry, the cooldown accounting and the panel) is a cross-module flow and
// lives in test/route/gateway-page.ts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-gateway-page-"));

const { isGatewayPage } = await import("../../lib/route/upstream-gateway-page.ts");

// Fabricated HTML from a gateway, with a fabricated contact address to check
// that the client hint goes through the same scrub as every other upstream body.
const HTML_405 =
  '<!doctype html><html><head><title>405</title></head><body>request not allowed; contact ops@example.invalid</body></html>'; // privacy:allow — fabricated sample

section("Detection: a web page is not the upstream's API");

{
  const htmlByHeader = new Response(HTML_405, {
    status: 405,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  const htmlByBody = new Response("  <HTML lang=\"en\"><body>405</body></html>", { status: 405 });
  const doctypeByBody = new Response("<!DOCTYPE html><html><body>405</body></html>", {
    status: 405,
    headers: { "content-type": "application/octet-stream" },
  });
  const jsonError = new Response(JSON.stringify({ error: "method not allowed" }), {
    status: 405,
    headers: { "content-type": "application/json" },
  });
  const pageTooLate = new Response(`${"x".repeat(220)}<html><body>405</body></html>`, { status: 405 });
  const htmlOk = new Response(HTML_405, {
    status: 200,
    headers: { "content-type": "text/html" },
  });

  check("405 + text/html → gateway page", await isGatewayPage(htmlByHeader));
  check("405 + <HTML after spaces, no content type → gateway page", await isGatewayPage(htmlByBody));
  check("405 + doctype under a wrong content type → gateway page", await isGatewayPage(doctypeByBody));
  check("405 + JSON error → not a gateway page", !(await isGatewayPage(jsonError)));
  check("HTML opening after the first 200 bytes → not a gateway page", !(await isGatewayPage(pageTooLate)));
  check("200 + HTML → not a gateway page", !(await isGatewayPage(htmlOk)));
}

finish();
