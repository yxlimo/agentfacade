// AgentFacade plugin test SDK (plugin runtime verification plan §3.2/§3.3).
//
// Plugin code always runs inside the Go host process's moejs runtime via the
// `agentfacade-plugin-test` NDJSON runner. Node only orchestrates the session
// and asserts on results; this package intentionally imports no host source
// and only uses Node built-in modules.
//
// Exports:
//   startPluginTest(options)   -> test session bound to a loaded plugin
//   startFakeUpstream(handler) -> local 127.0.0.1 fake upstream + request log

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SDK_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SDK_DIR, "..", "..");

/**
 * Resolve the runner command in the documented order:
 *   1. env AGENTFACADE_PLUGIN_TEST_BIN (a published/built binary)
 *   2. <repo root>/go/bin/agentfacade-plugin-test
 *   3. `go run ./cmd/agentfacade-plugin-test` with cwd <repo root>/go
 */
export function resolvePluginTestCli() {
  const envBin = process.env.AGENTFACADE_PLUGIN_TEST_BIN;
  if (typeof envBin === "string" && envBin.trim() !== "") {
    const bin = envBin.trim();
    if (!fs.existsSync(bin)) {
      throw new Error(
        `agentfacade-plugin-test: AGENTFACADE_PLUGIN_TEST_BIN points to a missing file: ${bin}`,
      );
    }
    return { command: bin, args: [], cwd: undefined, display: bin };
  }

  const built = path.join(REPO_ROOT, "go", "bin", "agentfacade-plugin-test");
  if (fs.existsSync(built)) {
    return { command: built, args: [], cwd: undefined, display: built };
  }

  const goDir = path.join(REPO_ROOT, "go");
  const cmdDir = path.join(goDir, "cmd", "agentfacade-plugin-test");
  if (fs.existsSync(cmdDir)) {
    return {
      command: "go",
      args: ["run", "./cmd/agentfacade-plugin-test"],
      cwd: goDir,
      display: "go run ./cmd/agentfacade-plugin-test",
    };
  }

  throw new Error(
    "agentfacade-plugin-test CLI not found: set AGENTFACADE_PLUGIN_TEST_BIN to the runner " +
      `binary, or build ${built} with "go build -o go/bin/agentfacade-plugin-test ./cmd/agentfacade-plugin-test"`,
  );
}

/**
 * Start the runner process for one plugin directory, perform `load`, and
 * return a session bound to the loaded plugin.
 *
 * options:
 *   dir           plugin directory (required, resolved to an absolute path)
 *   config        JSON object injected into host.config.get
 *   store         namespaced preload { account: { [accountId]: { [key]: value } }, plugin: { [key]: value }, secrets: { [key]: value } }
 *   callTimeoutMs per-hook call timeout in milliseconds
 *   nowMs         initial injected clock value (epoch ms)
 */
export async function startPluginTest(options = {}) {
  if (options === null || typeof options !== "object") {
    throw new TypeError("startPluginTest(options): options object is required");
  }
  if (typeof options.dir !== "string" || options.dir.trim() === "") {
    throw new Error("startPluginTest(options): options.dir is required");
  }
  const cli = resolvePluginTestCli();
  const pluginDir = path.resolve(options.dir);
  if (!fs.existsSync(pluginDir)) {
    throw new Error(`startPluginTest: plugin directory does not exist: ${pluginDir}`);
  }

  const childEnv = { ...process.env };
  if (cli.command === "go" && childEnv.CGO_ENABLED === undefined) {
    // The repo builds and tests the Go side with CGO_ENABLED=0 (no C
    // toolchain required); propagate that default to the `go run` fallback.
    childEnv.CGO_ENABLED = "0";
  }
  const child = spawn(cli.command, cli.args, {
    cwd: cli.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
  });

  let nextId = 1;
  const pending = new Map();
  let stdoutBuf = "";
  let stderrBuf = "";
  let closed = false;
  let closeInfo = null;
  let closeWaitResolve;
  const closeWait = new Promise((resolve) => {
    closeWaitResolve = resolve;
  });

  function failPending(error) {
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }
    pending.clear();
  }

  function markClosed(info) {
    if (closed) return;
    closed = true;
    closeInfo = info;
    const tail = stderrBuf.trim();
    const detail = tail ? `: ${tail}` : "";
    failPending(
      new Error(
        `agentfacade-plugin-test exited before answering (code=${info.code}, signal=${info.signal})${detail}`,
      ),
    );
    closeWaitResolve(info);
  }

  child.on("error", (err) => {
    const wrapped = new Error(
      `failed to start agentfacade-plugin-test (${cli.display}): ${err.message}`,
    );
    wrapped.cause = err;
    failPending(wrapped);
    markClosed({ code: null, signal: null, error: wrapped });
  });

  child.on("close", (code, signal) => {
    markClosed({ code, signal });
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk;
    if (stderrBuf.length > 16384) stderrBuf = stderrBuf.slice(-16384);
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let index = stdoutBuf.indexOf("\n");
    while (index >= 0) {
      const line = stdoutBuf.slice(0, index).trim();
      stdoutBuf = stdoutBuf.slice(index + 1);
      if (line !== "") handleLine(line);
      index = stdoutBuf.indexOf("\n");
    }
  });

  child.stdin.on("error", (err) => {
    if (closed) return;
    failPending(new Error(`agentfacade-plugin-test stdin error: ${err.message}`));
  });

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (err) {
      failPending(
        new Error(`agentfacade-plugin-test: invalid NDJSON on stdout: ${line.slice(0, 200)}`),
      );
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.ok) {
      waiter.resolve(message.result);
      return;
    }
    const rpc = message.error || {};
    const error = new Error(rpc.message || rpc.code || "agentfacade-plugin-test request failed");
    if (rpc.code) error.code = rpc.code;
    waiter.reject(error);
  }

  function request(method, params = {}) {
    if (closed) {
      return Promise.reject(
        new Error(`agentfacade-plugin-test is closed (method ${method}, process exit ${JSON.stringify(closeInfo)})`),
      );
    }
    const id = nextId++;
    const line = `${JSON.stringify({ id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, method });
      try {
        child.stdin.write(line, (err) => {
          if (!err) return;
          const waiter = pending.get(id);
          if (waiter) {
            pending.delete(id);
            waiter.reject(new Error(`agentfacade-plugin-test write failed: ${err.message}`));
          }
        });
      } catch (err) {
        pending.delete(id);
        reject(new Error(`agentfacade-plugin-test write failed: ${err.message}`));
      }
    });
  }

  const spawned = new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (err) => {
      reject(
        new Error(
          `failed to start agentfacade-plugin-test (${cli.display}): ${err.message}`,
        ),
      );
    });
  });

  let closing = null;
  async function close() {
    if (closed) return;
    if (closing) return closing;
    closing = (async () => {
      let shutdownError = null;
      try {
        await request("shutdown", {});
      } catch (err) {
        if (!closed) shutdownError = err;
      }
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 5000);
      });
      const outcome = await Promise.race([closeWait.then(() => "closed"), timeout]);
      clearTimeout(timer);
      if (outcome === "timeout" && !closed) {
        try {
          child.stdin.end();
        } catch {
          // stdin may already be closed.
        }
        const endOutcome = await Promise.race([
          closeWait.then(() => "closed"),
          new Promise((resolve) => setTimeout(() => resolve("timeout"), 1000)),
        ]);
        if (endOutcome === "timeout" && !closed) {
          child.kill("SIGKILL");
          await Promise.race([
            closeWait,
            new Promise((resolve) => setTimeout(resolve, 1000)),
          ]);
        }
      }
      if (shutdownError && !closed) throw shutdownError;
    })();
    try {
      return await closing;
    } finally {
      closing = null;
    }
  }

  try {
    await spawned;
    const loadParams = { dir: pluginDir };
    if (options.config !== undefined) loadParams.config = options.config;
    if (options.store !== undefined) loadParams.store = options.store;
    if (options.callTimeoutMs !== undefined) loadParams.callTimeoutMs = options.callTimeoutMs;
    if (options.nowMs !== undefined) loadParams.nowMs = options.nowMs;
    const loaded = await request("load", loadParams);
    const plugin = loaded && loaded.plugin;
    if (!plugin) {
      throw new Error("agentfacade-plugin-test: load returned no plugin");
    }
    if (plugin.state === "failed") {
      throw new Error(
        `agentfacade-plugin-test: plugin ${plugin.id} failed to load: ${plugin.err || "unknown error"}`,
      );
    }
    if (plugin.state !== "active") {
      throw new Error(
        `agentfacade-plugin-test: plugin ${plugin.id} is ${plugin.state}; expected active`,
      );
    }
    return makeSession(plugin);
  } catch (err) {
    try {
      await close();
    } catch {
      // Keep the original startup/load error.
    }
    throw err;
  }

  function makeSession(plugin) {
    function putOpts(params, opts) {
      if (opts && typeof opts === "object") {
        if (opts.accountId !== undefined) params.accountId = opts.accountId;
        if (opts.pluginId !== undefined) params.pluginId = opts.pluginId;
        if (opts.platform !== undefined) params.platform = opts.platform;
      }
      return params;
    }
    return {
      plugin,
      pid: child.pid,
      async call(hook, args, opts) {
        if (typeof hook !== "string" || hook === "") {
          throw new TypeError("call(hook, args?, opts?): hook must be a non-empty string");
        }
        const params = { hook };
        if (args !== undefined) params.args = args;
        return request("call", putOpts(params, opts));
      },
      async callMulti(hook, argsArray, opts) {
        if (typeof hook !== "string" || hook === "") {
          throw new TypeError("callMulti(hook, argsArray, opts?): hook must be a non-empty string");
        }
        if (!Array.isArray(argsArray)) {
          throw new TypeError("callMulti(hook, argsArray, opts?): argsArray must be an array");
        }
        if (hook === "handle") {
          const ctx = argsArray[0] && typeof argsArray[0] === "object" ? argsArray[0] : {};
          const call = argsArray[1] && typeof argsArray[1] === "object" ? argsArray[1] : {};
          const params = {
            modelId: call.modelId ?? call.body?.model ?? "",
            dialect: call.dialect ?? "chat",
            req: call.body ?? {},
          };
          const accountId = opts?.accountId ?? ctx?.account?.accountId ?? ctx?.account?.id ?? ctx?.accountId;
          if (accountId !== undefined) params.accountId = accountId;
          let platform = opts?.platform;
          if (platform === undefined) {
            if (ctx.platform && typeof ctx.platform === "object") platform = ctx.platform;
            else if (ctx.kind || ctx.platform || ctx.platformId || ctx.baseUrl) {
              platform = {
                platformId: ctx.platformId ?? (typeof ctx.platform === "string" ? ctx.platform : ""),
                kind: ctx.kind ?? "",
                label: ctx.label ?? "",
                baseUrl: ctx.baseUrl ?? "",
                allowedHosts: ctx.allowedHosts ?? [],
              };
            }
          }
          if (platform !== undefined) params.platform = platform;
          return request("callHandle", params);
        }
        const params = { hook, multiArgs: argsArray };
        return request("call", putOpts(params, opts));
      },
      async storeAccountGet(key, accountId) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeAccountGet(key, accountId?): key must be a non-empty string");
        }
        return request("store.account.get", { accountId: accountId ?? "", key });
      },
      async storeAccountSet(key, value, accountId) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeAccountSet(key, value, accountId?): key must be a non-empty string");
        }
        return request("store.account.set", {
          accountId: accountId ?? "",
          key,
          value: value === undefined ? null : value,
        });
      },
      async storeAccountList(prefix, accountId) {
        if (prefix !== undefined && typeof prefix !== "string") {
          throw new TypeError("storeAccountList(prefix?, accountId?): prefix must be a string");
        }
        return request("store.account.list", { accountId: accountId ?? "", prefix: prefix ?? "" });
      },
      async storeAccountDelete(key, accountId) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeAccountDelete(key, accountId?): key must be a non-empty string");
        }
        return request("store.account.delete", { accountId: accountId ?? "", key });
      },
      async storePluginGet(key) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storePluginGet(key): key must be a non-empty string");
        }
        return request("store.plugin.get", { key });
      },
      async storePluginSet(key, value) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storePluginSet(key, value): key must be a non-empty string");
        }
        return request("store.plugin.set", {
          key,
          value: value === undefined ? null : value,
        });
      },
      async storePluginList(prefix) {
        if (prefix !== undefined && typeof prefix !== "string") {
          throw new TypeError("storePluginList(prefix?): prefix must be a string");
        }
        return request("store.plugin.list", { prefix: prefix ?? "" });
      },
      async storePluginDelete(key) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storePluginDelete(key): key must be a non-empty string");
        }
        return request("store.plugin.delete", { key });
      },
      async storeSecretsGet(key) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeSecretsGet(key): key must be a non-empty string");
        }
        return request("store.secrets.get", { key });
      },
      async storeSecretsSet(key, value, kind) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeSecretsSet(key, value, kind?): key must be a non-empty string");
        }
        return request("store.secrets.set", {
          key,
          kind: kind ?? "",
          value: value === undefined ? null : value,
        });
      },
      async storeSecretsDelete(key) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("storeSecretsDelete(key): key must be a non-empty string");
        }
        return request("store.secrets.delete", { key });
      },
      async configGet(key) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("configGet(key): key must be a non-empty string");
        }
        return request("config.get", { key });
      },
      async configSet(key, value) {
        if (typeof key !== "string" || key === "") {
          throw new TypeError("configSet(key, value): key must be a non-empty string");
        }
        return request("config.set", { key, value: value === undefined ? null : value });
      },
      async clockSet(ms) {
        if (typeof ms !== "number" || !Number.isFinite(ms)) {
          throw new TypeError("clockSet(ms): ms must be a finite number");
        }
        return request("clock.set", { nowMs: ms });
      },
      async clockAdvance(ms) {
        if (typeof ms !== "number" || !Number.isFinite(ms)) {
          throw new TypeError("clockAdvance(ms): ms must be a finite number");
        }
        return request("clock.advance", { ms });
      },
      async logs() {
        const result = await request("logs", {});
        return Array.isArray(result && result.entries) ? result.entries : [];
      },
      async close() {
        await close();
      },
    };
  }
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * Start a local fake upstream bound to 127.0.0.1 on an ephemeral port.
 * Recorded requests are pushed to `requests` as { method, url, headers, body }
 * (url is the request path + query as sent; body is a utf8 string).
 *
 * handler(entry) may be async and returns { status, headers, body }:
 *   - body string   -> sent as utf8
 *   - body Buffer   -> sent as is
 *   - body object   -> JSON stringified, content-type defaults to application/json
 */
export async function startFakeUpstream(handler = async () => ({ status: 200, body: "" })) {
  if (typeof handler !== "function") {
    throw new TypeError("startFakeUpstream(handler): handler must be a function");
  }
  const requests = [];
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      // Let the handler see an empty body if the client aborted mid-request.
    }
    const entry = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: { ...req.headers },
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(entry);

    let reply;
    try {
      reply = await handler(entry);
    } catch (err) {
      reply = {
        status: 500,
        headers: { "content-type": "application/json" },
        body: { error: err instanceof Error ? err.message : String(err) },
      };
    }
    if (reply === undefined || reply === null) reply = { status: 200, body: "" };
    const status = typeof reply.status === "number" ? reply.status : 200;
    const headers = reply.headers && typeof reply.headers === "object" ? { ...reply.headers } : {};
    let payload = reply.body;
    let jsonBody = false;
    if (payload === undefined || payload === null) {
      payload = Buffer.alloc(0);
    } else if (Buffer.isBuffer(payload)) {
      // Already bytes.
    } else if (typeof payload === "string") {
      payload = Buffer.from(payload, "utf8");
    } else {
      jsonBody = true;
      payload = Buffer.from(JSON.stringify(payload), "utf8");
    }
    if (jsonBody && !hasHeader(headers, "content-type")) {
      headers["content-type"] = "application/json";
    }
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && value !== null) res.setHeader(key, value);
    }
    res.statusCode = status;
    res.end(payload);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
