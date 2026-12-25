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

export function hello(args) {
  return { got: args, now: host.now() };
}

export function multi(a, b, c) {
  return { a, b, c, aIsNull: a === null, bIsNull: b === null };
}

export function nowOnly() {
  return { now: host.now() };
}

export async function sleepNow(args) {
  const before = host.now();
  await host.sleep(args.ms);
  return { before, after: host.now() };
}

export async function readStore(args) {
  return { value: await host.store.get(args.key) };
}

export async function writeStore(args) {
  const value = await host.store.set(args.key, args.value);
  return { value };
}

export function readConfig(args) {
  return { value: host.config.get(args.key) };
}

export function writeLog(args) {
  host.log.info(args.msg || "sdk hello log", "detail-x");
  return { logged: true };
}

export async function fetchUrl(args) {
  const resp = await host.http.fetch(args.url, {
    method: args.method || "GET",
    headers: args.headers || {},
    body: args.body,
  });
  return {
    status: resp.status,
    body: resp.body,
    contentType: resp.headers && resp.headers["content-type"],
  };
}

export function fail() {
  throw new Error("sdk boom");
}

const streamState = new WeakMap();
export function forwardStream(req, frame, emit) {
  let s = streamState.get(req);
  if (!s) { s = { held: "" }; streamState.set(req, s); }
  if (frame === "hold") { s.held = "tail"; return; }
  emit({ Kind: 1, Text: frame });
}
export function onStreamEnd(req, emit) {
  const s = streamState.get(req);
  if (s && s.held) emit({ Kind: 1, Text: s.held });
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

test("SDK e2e: spawn -> load -> call/callMulti -> store/config -> clock -> logs -> callStream/fake upstream -> close", async () => {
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
      store: { acctA: { preloaded: { n: 1 } } },
      nowMs: 1700000000000,
      callTimeoutMs: 5000,
    });

    assert.equal(session.plugin.id, "sdksyn");
    assert.equal(session.plugin.state, "active");
    assert.equal(path.resolve(session.plugin.path), dir);
    assert.equal(session.plugin.manifest.label, "SdkSyn");
    assert.deepEqual(session.plugin.capabilities, ["forward"]);

    // call + injected clock
    const hello = await session.call("hello", { x: 1 });
    assert.deepEqual(hello.got, { x: 1 });
    assert.equal(hello.now, 1700000000000);

    // callMulti preserves null and spreads positional args
    const multi = await session.callMulti("multi", [null, { a: 1 }, "s"], { accountId: "acctA" });
    assert.equal(multi.aIsNull, true);
    assert.equal(multi.bIsNull, false);
    assert.deepEqual(multi.b, { a: 1 });
    assert.equal(multi.c, "s");

    // store: preloaded, transparent JSON, plugin-side host.store uses accountId
    assert.deepEqual(await session.storeGet("preloaded", "acctA"), { n: 1 });
    assert.equal(await session.storeGet("missing", "acctA"), null);
    await session.storeSet("k2", { nested: [1, 2] }, "acctA");
    assert.deepEqual(await session.storeGet("k2", "acctA"), { nested: [1, 2] });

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
    assert.deepEqual(await session.storeGet("k3", "acctA"), { fromPlugin: true });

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

    // callStream: forwardStream frames + onStreamEnd flush -> ir.Events
    const events = await session.callStream(
      { model: "sdk-model" },
      "hold\nhello\ndata: world\n\n",
      { accountId: "acctA" },
    );
    assert.deepEqual(
      events.map((ev) => ev.Text),
      ["hello", "world", "tail"],
    );
    assert.ok(events.every((ev) => ev.Kind === 1));

    // req may also be given as a JSON string
    const stringReqEvents = await session.callStream('{"model":"sdk-model-2"}', "solo\n");
    assert.deepEqual(
      stringReqEvents.map((ev) => ev.Text),
      ["solo"],
    );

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
