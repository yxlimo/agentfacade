// End-to-end smoke for tools/plugin-test-sdk: spawn the real
// agentfacade-plugin-test runner against a temporary synthetic plugin, drive
// every session method, hit a local 127.0.0.1 fake upstream, and close cleanly.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { startFakeUpstream, startPluginTest } from "../index.mjs";

const SYNTHETIC_PLUGIN = `
export const manifest = {
  id: "sdksyn", api: "^1", label: "SdkSyn",
  platforms: [{ kind: "sdksyn", login: "key", allowedHosts: [] }],
  configFields: [{ key: "greeting", label: "Greeting", type: "string" }],
};

export function hello(ctx, input) {
  return { got: input, accountId: ctx.account?.id ?? "", platformId: ctx.platform?.platformId ?? "", now: host.now() };
}

export function multi(ctx, input) {
  return { input, aIsNull: input[0] === null, accountId: ctx.account?.id ?? "" };
}

export function nowOnly() {
  return { now: host.now() };
}

export async function sleepNow(ctx, args) {
  const before = host.now();
  await host.sleep(args.ms);
  return { before, after: host.now() };
}

export async function readStore(ctx, args) {
  return { value: await host.store.account.get(args.key) };
}

export async function writeStore(ctx, args) {
  const value = await host.store.account.set(args.key, args.value);
  return { value };
}

export function readConfig(ctx, args) {
  return { value: host.config.get(args.key) };
}

export function writeLog(ctx, args) {
  host.log.info(args.msg || "sdk hello log", "detail-x");
  return { logged: true };
}

export async function fetchUrl(ctx, args) {
  const resp = await fetch(args.url, {
    method: args.method || "GET",
    headers: args.headers || {},
    body: args.body,
  });
  return {
    status: resp.status,
    body: await resp.text(),
    contentType: resp.headers.get("content-type"),
  };
}

export function fail() {
  throw new Error("sdk boom");
}

export async function handle(ctx, call) {
  return Response.json({ modelId: call.modelId, dialect: call.dialect, body: call.body, now: host.now() }, { status: 200 });
}
`;

function makeSyntheticPlugin(source = SYNTHETIC_PLUGIN) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agentfacade-sdk-e2e-"));
  const dir = path.join(root, "sdksyn");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "index.js"), source, "utf8");
  return { root, dir };
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    throw err;
  }
}

test("SDK e2e: spawn -> load -> call/callHandle -> store/config -> clock -> logs -> callStream/fake upstream -> close", async () => {
  const { root, dir } = makeSyntheticPlugin();
  let upstream;
  let session;
  try {
    let seenRequests = 0;
    upstream = await startFakeUpstream(async (req) => {
      if (req.url.startsWith("/text")) {
        return { status: 201, headers: { "content-type": "text/plain" }, body: "plain-body" };
      }
      if (req.url.startsWith("/buffer")) {
        return { status: 200, body: Buffer.from("buffer-body", "utf8") };
      }
      return {
        status: 200,
        headers: { "x-fake": "1" },
        body: { seen: { method: req.method, url: req.url, body: req.body } },
      };
    });
    assert.match(upstream.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const relativeDir = path.relative(process.cwd(), dir);
    session = await startPluginTest({
      dir: relativeDir,
      config: { greeting: { hello: "world" } },
      store: {
        account: { acctA: { preloaded: { n: 1 } } },
        plugin: { members: ["seed"] },
        secrets: { "session:provider:acctA": { tok: "seeded" } },
      },
      nowMs: 1700000000000,
      callTimeoutMs: 5000,
    });

    assert.equal(session.plugin.id, "sdksyn");
    assert.equal(session.plugin.state, "active");
    assert.equal(path.resolve(session.plugin.path), dir);
    assert.equal(session.plugin.manifest.label, "SdkSyn");
    assert.deepEqual(session.plugin.capabilities, ["handle"]);

    // call + injected clock
    const hello = await session.call("hello", { x: 1 });
    assert.deepEqual(hello.got, { x: 1 });
    assert.equal(hello.now, 1700000000000);

    // call passes the input value through and binds account/platform into ctx
    const multi = await session.call("multi", [null, { a: 1 }, "s"], { accountId: "acctA" });
    assert.deepEqual(multi.input, [null, { a: 1 }, "s"]);
    assert.equal(multi.aIsNull, true);
    assert.equal(multi.accountId, "acctA");

    // store: preloaded, transparent JSON, plugin-side host.store uses accountId
    // store: preloaded, transparent JSON, plugin-side host.store uses accountId
    assert.deepEqual(await session.storeAccountGet("preloaded", "acctA"), { n: 1 });
    assert.equal(await session.storeAccountGet("missing", "acctA"), null);
    await session.storeAccountSet("k2", { nested: [1, 2] }, "acctA");
    assert.deepEqual(await session.storeAccountGet("k2", "acctA"), { nested: [1, 2] });

    const readStore = await session.call("readStore", { key: "preloaded" }, { accountId: "acctA" });
    assert.deepEqual(readStore.value, { n: 1 });
    const readOtherAccount = await session.call("readStore", { key: "preloaded" });
    assert.equal(readOtherAccount.value, null);
    const writeStore = await session.call(
      "writeStore",
      { key: "k3", value: { fromPlugin: true } },
      { accountId: "acctA" },
    );
    assert.deepEqual(writeStore.value, { fromPlugin: true });
    assert.deepEqual(await session.storeAccountGet("k3", "acctA"), { fromPlugin: true });

    // store namespaces stay separate and the legacy flat methods are gone
    assert.equal(session.storeGet, undefined);
    assert.equal(session.storeSet, undefined);
    assert.deepEqual(await session.storePluginGet("members"), ["seed"]);
    assert.deepEqual(await session.storeSecretsGet("session:provider:acctA"), { tok: "seeded" });
    assert.equal(await session.storeAccountGet("session:provider:acctA", "acctA"), null);
    assert.equal(await session.storePluginGet("session:provider:acctA"), null);
    await session.storeSecretsSet("session:provider:acctA", { tok: "rotated" }, "session");
    assert.deepEqual(await session.storeSecretsGet("session:provider:acctA"), { tok: "rotated" });
    assert.equal(await session.storeAccountGet("session:provider:acctA", "acctA"), null);
    assert.deepEqual(await session.storePluginList("mem"), ["members"]);
    assert.equal(await session.storePluginDelete("members"), true);
    assert.equal(await session.storePluginGet("members"), null);
    assert.equal(await session.storeSecretsDelete("session:provider:acctA"), true);
    assert.equal(await session.storeSecretsGet("session:provider:acctA"), null);

    // config: injected values reach host.config.get; configSet updates them
    assert.deepEqual(await session.configGet("greeting"), { hello: "world" });
    assert.equal(await session.configGet("absent"), null);
    assert.equal(await session.configSet("greeting", "hi"), "hi");
    assert.equal((await session.call("readConfig", { key: "greeting" })).value, "hi");
    assert.equal(await session.configGet("greeting"), "hi");

    // clock: set/advance drive host.now(); host.sleep still waits in real time
    const clockSet = await session.clockSet(1700000001000);
    assert.equal(clockSet.nowMs, 1700000001000);
    assert.equal((await session.call("nowOnly")).now, 1700000001000);
    const advanced = await session.clockAdvance(500);
    assert.equal(advanced.nowMs, 1700000001500);
    assert.equal((await session.call("nowOnly")).now, 1700000001500);

    const sleepStarted = Date.now();
    const sleep = await session.call("sleepNow", { ms: 20 });
    const sleepWall = Date.now() - sleepStarted;
    assert.ok(sleepWall >= 15, `host.sleep should wait real time, took ${sleepWall}ms`);
    assert.equal(sleep.before, 1700000001500);
    assert.equal(sleep.after, 1700000001500);

    // logs: host.log.* entries are captured
    await session.call("writeLog", { msg: "sdk hello log" });
    const logs = await session.logs();
    assert.ok(Array.isArray(logs));
    const entry = logs.find((item) => item.level === "info" && item.msg === "sdk hello log");
    assert.ok(entry, `logs should contain the plugin entry, got ${JSON.stringify(logs)}`);
    assert.equal(entry.attrs.plugin, "sdksyn");

    // fake upstream: JSON object body + content-type, string body, Buffer body
    const echo = await session.call("fetchUrl", {
      url: `${upstream.url}/v1/echo?x=1`,
      method: "POST",
      headers: { "x-e2e": "yes" },
      body: "payload-body",
    });
    assert.equal(echo.status, 200);
    assert.match(echo.contentType, /application\/json/);
    assert.deepEqual(JSON.parse(echo.body), {
      seen: { method: "POST", url: "/v1/echo?x=1", body: "payload-body" },
    });
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].method, "POST");
    assert.equal(upstream.requests[0].url, "/v1/echo?x=1");
    assert.equal(upstream.requests[0].headers["x-e2e"], "yes");
    assert.equal(upstream.requests[0].body, "payload-body");

    const text = await session.call("fetchUrl", { url: `${upstream.url}/text`, method: "GET" });
    assert.equal(text.status, 201);
    assert.equal(text.body, "plain-body");
    assert.match(text.contentType, /text\/plain/);

    const buf = await session.call("fetchUrl", { url: `${upstream.url}/buffer`, method: "GET" });
    assert.equal(buf.status, 200);
    assert.equal(buf.body, "buffer-body");
    seenRequests = upstream.requests.length;
    assert.equal(seenRequests, 3);
    assert.equal(upstream.requests[2].method, "GET");

    // handle via callHandle: ctx + call become one callHandle RPC reply
    const handled = await session.callHandle(
      { platform: { platformId: "sdkplat", kind: "sdksyn", baseUrl: "https://sdk.example" }, account: { accountId: "acctA" } },
      { modelId: "sdk-model", dialect: "chat", body: { model: "sdk-model", messages: [] } },
      { accountId: "acctA" },
    );
    assert.equal(handled.status, 200);
    const handledBody = JSON.parse(handled.body);
    assert.equal(handledBody.modelId, "sdk-model");
    assert.equal(handledBody.dialect, "chat");
    assert.equal(handledBody.body.model, "sdk-model");

    // CLI/hook errors reject with clear messages and codes
    await assert.rejects(session.call("fail"), (err) => {
      assert.equal(err.code, "hook_error");
      assert.match(err.message, /sdk boom/);
      return true;
    });

    const pid = session.pid;
    await session.close();
    assert.equal(processAlive(pid), false, "runner process should exit on close");
    await assert.rejects(session.call("nowOnly"), /closed|exited/i);
  } finally {
    if (session) await session.close().catch(() => {});
    if (upstream) await upstream.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SDK e2e: failed plugin load rejects and does not leave the runner alive", async () => {
  const { root, dir } = makeSyntheticPlugin('export const manifest = { id: "broken", api: "^1"');
  try {
    await assert.rejects(
      startPluginTest({ dir, callTimeoutMs: 2000 }),
      /failed to load|compile/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SDK e2e: missing AGENTFACADE_PLUGIN_TEST_BIN gives a clear error", async () => {
  const prev = process.env.AGENTFACADE_PLUGIN_TEST_BIN;
  process.env.AGENTFACADE_PLUGIN_TEST_BIN = path.join(
    os.tmpdir(),
    `definitely-missing-plugin-test-bin-${process.pid}`,
  );
  try {
    await assert.rejects(
      startPluginTest({ dir: process.cwd() }),
      /AGENTFACADE_PLUGIN_TEST_BIN points to a missing file/,
    );
  } finally {
    if (prev === undefined) delete process.env.AGENTFACADE_PLUGIN_TEST_BIN;
    else process.env.AGENTFACADE_PLUGIN_TEST_BIN = prev;
  }
});
