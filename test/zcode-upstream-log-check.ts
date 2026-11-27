// test/zcode-upstream-log-check.ts — 上游拒了的时候，它的正文要落进日志。
//
//   node --experimental-strip-types test/zcode-upstream-log-check.ts
//
// Offline: a temp data directory plus an in-process fake upstream. No real
// upstream is contacted, no quota is spent.
//
// What this pins down:
//   1. a refusal puts the upstream's own body into the log, together with the
//      status, the model and the request id;
//   2. the body is cut at 500 characters — the head is there, the tail is not;
//   3. a token inside the body is not in the log;
//   4. the business refusal (a 200 carrying a code) is logged the same way —
//      that is the one that becomes a 402 on our side, and it used to be the
//      one with no body in the logs at all;
//   5. the judgement did not move: the upstream status is still the upstream
//      status and the client still sees the same status as before.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zcode-upstream-log-"));
process.env.FACADE_DATA_DIR = tmp;

let pass = 0;
let fail = 0;

function check(name: string, ok: unknown, detail = ""): void {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(name: string): void {
  console.log("");
  console.log(name);
}

async function caught(run: () => Promise<unknown>): Promise<any> {
  try {
    await run();
    return null;
  } catch (e) {
    return e;
  }
}

const { startFakeUpstream } = await import("./fake-upstream.ts");

// One answer at a time; the fake upstream records what it was asked for.
let status = 402;
let body = "";
let headers: Record<string, string> = { "content-type": "application/json" };
const fake = await startFakeUpstream(() => ({ status, body, headers }));

// The transport reads its base URL when the module is loaded, so set it first.
process.env.ZCODE_BASE_URL = fake.url;

const { captureLog } = await import("./log-capture.ts");
const { upstreamStatusOf } = await import("../lib/upstream-status.ts");
const { addAccount } = await import("../lib/providers.ts");
const { setSecret } = await import("../lib/store.ts");
const { sessionId } = await import("../lib/zcode/auth.ts");
const { zcodeChat } = await import("../lib/zcode/transport.ts");

const year = Date.now() + 365 * 24 * 3600 * 1000;
const account = addAccount({ platform: "zcode", alias: "upstream log check" });
if (!account.ok || !account.id) throw new Error(`ZCode account not created: ${JSON.stringify(account)}`);
const accountId = account.id;
setSecret(sessionId(accountId), "session", {
  token: "test-only-jwt-token",
  provider: "zai",
  deviceId: "00000000-0000-4000-8000-000000000000",
  generation: 1,
  expiresAtMs: year,
});

/**
 * 打一次上游，把日志行与抛出的错误一起拿回来。
 *
 * 抓的是 log.warn（上游的拒绝都记在那儿），按 `[ZCODE]` 挑出那一行。
 */
async function ask(): Promise<{ line: string; error: any }> {
  const capture = captureLog({ methods: ["warn"] });
  const error = await caught(() =>
    zcodeChat(
      { model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: false },
      { providerId: accountId },
    ),
  );
  const line = capture.lines.warn.find((one) => one.includes("[ZCODE]")) ?? "";
  capture.restore();
  return { line, error };
}

/** 日志行里正文那一段（分隔符是全角冒号，URL 里没有）。 */
function loggedBody(line: string): string {
  const at = line.indexOf("：");
  return at < 0 ? "" : line.slice(at + 1);
}

/* ------------------------------------------------------------------ *
 * 1. HTTP 402: the body, the model and the request id are in the log
 * ------------------------------------------------------------------ */
section("HTTP 402: the upstream's body, the model and the request id are logged");

{
  status = 402;
  headers = { "content-type": "application/json" };
  body = JSON.stringify({
    code: 1005,
    msg: "ZC-MARKER-PLAN-SPENT",
    access_token: "zc-secret-token-must-not-be-logged",
  });
  const before = fake.requests.length;
  const { line, error } = await ask();
  const sent = fake.requests[before]?.headers["x-request-id"] ?? "";
  check("a [ZCODE] line was written", line !== "", line);
  check("the status is in the line", line.includes("402"), line);
  check("the model's id is in the line", line.includes("model=glm-5.3"), line);
  check("the request id we sent is in the line", Boolean(sent) && line.includes(sent), line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-PLAN-SPENT"), line);
  check("the token in the body is not", !line.includes("zc-secret-token-must-not-be-logged"), line);
  check("the upstream status is still 402", upstreamStatusOf(error) === 402, String(upstreamStatusOf(error)));
  check("the client still sees 502", error?.status === 502, String(error?.status));
}

/* ------------------------------------------------------------------ *
 * 2. A long body: only the first 500 characters are logged
 * ------------------------------------------------------------------ */
section("A long body: the log keeps the first 500 characters");

{
  status = 402;
  headers = { "content-type": "text/plain" };
  body = `ZC-MARKER-HEAD ${"z".repeat(700)} ZC-MARKER-TAIL`;
  const { line } = await ask();
  const logged = loggedBody(line);
  check("the head of the body is there", logged.includes("ZC-MARKER-HEAD"), logged.slice(0, 60));
  check("the tail is not", !logged.includes("ZC-MARKER-TAIL"), logged.slice(-60));
  check("the body is cut at 500 characters", logged.length === 500, String(logged.length));
}

/* ------------------------------------------------------------------ *
 * 3. The business refusal: a 200 carrying a code
 * ------------------------------------------------------------------ */
section("A business code in a 200: the body is logged too (this is the 402 on our side)");

{
  status = 200;
  headers = { "content-type": "application/json" };
  body = JSON.stringify({ code: 1005, msg: "ZC-MARKER-BUSINESS-QUOTA" });
  const { line, error } = await ask();
  check("a [ZCODE] line was written", line !== "", line);
  check("the upstream's body is in the line", line.includes("ZC-MARKER-BUSINESS-QUOTA"), line);
  check("the line says it was a business error", line.includes("业务错误"), line);
  check("the model's id is in the line", line.includes("model=glm-5.3"), line);
  check("the client still sees 402", error?.status === 402, String(error?.status));
}

/* ------------------------------------------------------------------ *
 * 4. The request id the upstream names wins over the one we sent
 * ------------------------------------------------------------------ */
section("The upstream's own request id is the one that is logged");

{
  status = 402;
  headers = { "content-type": "application/json", "x-request-id": "zc-upstream-request-id-1" };
  body = JSON.stringify({ code: 402, msg: "ZC-MARKER-WITH-UPSTREAM-ID" });
  const { line } = await ask();
  check(
    "the upstream's request id is in the line",
    line.includes("request_id=zc-upstream-request-id-1"),
    line,
  );
}

/* ------------------------------------------------------------------ *
 * 5. A 401 is logged the same way
 * ------------------------------------------------------------------ */
section("HTTP 401: the body is logged the same way");

{
  status = 401;
  headers = { "content-type": "application/json" };
  body = JSON.stringify({ error: { message: "ZC-MARKER-SESSION-EXPIRED" } });
  const { line, error } = await ask();
  check("the upstream's body is in the line", line.includes("ZC-MARKER-SESSION-EXPIRED"), line);
  check("the status is in the line", line.includes("401"), line);
  check("the client still sees 401", error?.status === 401, String(error?.status));
}

await fake.close();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
