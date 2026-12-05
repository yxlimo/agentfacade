/**
 * What does pi do when the upstream goes silent mid-stream after a complete tool_use?
 *
 * Runs the real pi @earendil-works/pi-ai + pi-agent code (extracted from a git tag of the
 * pi checkout at runtime) against a fake Anthropic SSE upstream on 127.0.0.1, and applies
 * pi's real retry classifier plus coding-agent's session retry rule.
 *
 *   1. extract the tag's packages/*  -> temp dir (deleted at exit)
 *   2. stub the npm deps that aren't vendored (no network, nothing installed)
 *   3. per scenario: fake upstream answers with a fixed SSE shape, real agent loop runs,
 *      session-level retry rule (agent-session.ts:1291 _willRetryAfterAgentEnd and
 *      _handlePostAgentRun at 2095) decides whether the turn is restarted
 *   4. print per-scenario: requests made, did the tool execute, errorMessage, retry verdict
 *
 * Measured (requests / tool executed):
 *   pi v1.6.0          A 1/no  B 4/no  C 1/no  D 4/no  E 1/yes  F 4/no
 *   pi v1.8.0, v1.6.1  A 4/no  B 4/no  C 1/no  D 4/no  E 1/yes  F 4/no
 * The difference is one entry added to RETRYABLE_PROVIDER_ERROR_PATTERN in
 * packages/ai/src/utils/retry.ts: '"type"\s*:\s*"api_error"'. It is absent in every tag up
 * to v1.6.0 and present from v1.6.1 on, so the api_error envelope around the idle-timeout
 * message makes the failure retryable only on pi >= 1.6.1. On pi <= 1.6.0 the same frame is
 * dropped after one request unless the message itself carries a retryable phrase
 * (scenario B: " timed out", scenario F: "stream ended before message_stop").
 *
 * Usage: node test/e2e/pi-silence-retry.mjs [tag]
 *
 * Usage: node test/e2e/pi-silence-retry.mjs
 * Needs: git checkout of pi at ~/otherprojects/pi (tag v1.8.0). Nothing else.
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const PI_REPO = process.env.PI_REPO ?? path.join(os.homedir(), "otherprojects", "pi");
const TAG = process.argv[2] ?? process.env.PI_TAG ?? "v1.8.0";
// coding-agent SETTINGS_DEFAULTS.retry.maxRetries = 3 (settings-defaults.ts:20)
const MAX_RETRIES = 3;

// ---------------------------------------------------------------- pi sources

function buildPiTree() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "pi18-"));
  const nm = path.join(out, "node_modules");
  execSync(`git -C ${PI_REPO} archive ${TAG} packages | tar -x -C ${out}`, { stdio: "pipe" });
  fs.mkdirSync(path.join(nm, "@earendil-works"), { recursive: true });

  const walk = (dir, acc = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, acc);
      else if (e.name.endsWith(".ts")) acc.push(p);
    }
    return acc;
  };

  for (const d of fs.readdirSync(path.join(out, "packages"))) {
    const dir = path.join(out, "packages", d);
    const pj = path.join(dir, "package.json");
    if (!fs.existsSync(pj)) continue;
    const name = JSON.parse(fs.readFileSync(pj, "utf8")).name;
    if (!name) continue;
    // workspace packages resolve "./dist/index.js" in their exports map; point dist back at src
    const src = path.join(dir, "src");
    if (fs.existsSync(src)) {
      for (const f of walk(src)) {
        const rel = path.relative(src, f);
        const dest = path.join(dir, "dist", rel.replace(/\.ts$/, ".js"));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const up = path.relative(path.dirname(dest), path.join(src, rel)).split(path.sep).join("/");
        fs.writeFileSync(dest, `export * from "${up}";\n`);
      }
    }
    const link = path.join(nm, ...name.split("/"));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      fs.symlinkSync(dir, link);
    } catch {}
  }

  const stub = (spec, body) => {
    const dir = path.join(nm, ...spec.split("/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: spec, version: "0.0.0", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(path.join(dir, "index.js"), body);
  };

  // Only the Anthropic path is exercised. The SDK is replaced by a transport that issues a
  // plain fetch to model.baseUrl; every other dependency below is imported by modules in the
  // graph of anthropic-messages.ts but never reached on this path.
  stub(
    "@anthropic-ai/sdk",
    `export default class Anthropic {
  constructor(o = {}) { this.options = o; }
  withOptions(o) { return new this.constructor({ ...this.options, ...o }); }
  get beta() {
    return { messages: { create: (body, opts) => ({ asResponse: () => this._send(body, opts) }) } };
  }
  async _send(body, opts = {}) {
    const base = (this.options.baseURL ?? "").replace(/\\/$/, "");
    return fetch(base + "/v1/messages?beta=true", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "text/event-stream",
        ...(this.options.defaultHeaders ?? {}),
        ...(this.options.apiKey ? { "x-api-key": this.options.apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
      dispatcher: undefined,
    });
  }
  static APIError = class APIError extends Error {};
}
export class APIError extends Error {}
`,
  );
  stub("partial-json", `export const Allow = { ALL: 1 };\nexport function parse(t) { return JSON.parse(t); }\nexport default { parse };\n`);
  stub("@google/genai", `export class GoogleGenAI {}\nexport const FunctionCallingConfigMode = {};\nexport const HarmCategory = {};\nexport const HarmBlockThreshold = {};\nexport const ThinkingLevel = {};\nexport const Type = {};\n`);
  stub("openai", `export default class OpenAI { constructor() {} static APIError = class APIError extends Error {}; }\nexport class APIError extends Error {}\n`);
  stub("@aws-sdk/client-bedrock-runtime", `export class BedrockRuntimeClient {}\nexport class BedrockRuntimeServiceException extends Error {}\nexport class ConverseStreamCommand {}\n`);
  stub("@aws-sdk/credential-provider-node", `export const defaultProvider = () => undefined;\n`);
  stub("@smithy/node-http-handler", `export class NodeHttpHandler {}\n`);
  stub("http-proxy-agent", `export class HttpProxyAgent {}\n`);
  stub("https-proxy-agent", `export class HttpsProxyAgent {}\n`);

  return out;
}

// ---------------------------------------------------------------- fake upstream

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * The production failure shape: message_start, tool_use block with its full input_json_delta,
 * then nothing (no content_block_stop, no message_delta, no message_stop).
 */
function silentAfterToolUse(model) {
  return (
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_silent",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    }) +
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_silent_1", name: "record_note", input: {} },
    }) +
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"text":"hello from the fake upstream"}' },
    })
  );
}

function happyEnd(model) {
  return (
    silentAfterToolUse(model) +
    sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 9 },
    }) +
    sse("message_stop", { type: "message_stop" })
  );
}

const GATEWAY_TEXT = (model) => `upstream sent nothing for 240s mid-stream (model=${model})`;

const SCENARIOS = [
  {
    id: "A",
    label: "现状: 静默 240s 后 event:error + api_error 外壳",
    body: (model) =>
      silentAfterToolUse(model) +
      sse("error", {
        type: "error",
        error: { type: "api_error", message: GATEWAY_TEXT(model) },
      }),
  },
  {
    id: "B",
    label: "A + 末尾加 ' timed out'",
    body: (model) =>
      silentAfterToolUse(model) +
      sse("error", {
        type: "error",
        error: { type: "api_error", message: GATEWAY_TEXT(model) + " timed out" },
      }),
  },
  {
    id: "C",
    label: "同 A, 但 data 不含 \"type\":\"api_error\" 外壳",
    body: (model) => silentAfterToolUse(model) + sse("error", { message: GATEWAY_TEXT(model) }),
  },
  {
    id: "D",
    label: "不发 error, 直接断连 (缺 message_stop)",
    body: (model) => silentAfterToolUse(model),
  },
  {
    id: "E",
    label: "对照组: 正常收尾 (content_block_stop + message_stop)",
    body: (model) => happyEnd(model),
  },
  {
    id: "F",
    label: "只换文本: 'Anthropic stream ended before message_stop'",
    body: (model) => silentAfterToolUse(model) + sse("error", { message: "Anthropic stream ended before message_stop" }),
  },
];

function startUpstream() {
  const state = { requests: [], respond: () => "" };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      state.requests.push({ url: req.url, body: raw });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(state.respond(raw));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.port = server.address().port;
      state.close = () => new Promise((r) => server.close(() => r()));
      resolve(state);
    });
  });
}

// ---------------------------------------------------------------- run scenarios

async function main() {
  const tree = buildPiTree();
  const cleanup = [];
  let exitCode = 0;
  try {
    const { streamSimple } = await import(path.join(tree, "packages/ai/src/api/anthropic-messages.ts"));
    const { runAgentLoop, runAgentLoopContinue } = await import(path.join(tree, "packages/agent/src/agent-loop.ts"));
    const { isRetryableAssistantError } = await import(path.join(tree, "packages/ai/src/utils/retry.ts"));

    const upstream = await startUpstream();
    cleanup.push(() => upstream.close());
    const modelId = "glm-5.3";
    const model = {
      id: modelId,
      provider: "agentfacade",
      api: "anthropic-messages",
      name: modelId,
      baseUrl: `http://127.0.0.1:${upstream.port}`,
      maxTokens: 4096,
      input: ["text"],
      output: ["text"],
      reasoning: false,
      contextWindow: 200000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const rows = [];
    for (const scenario of SCENARIOS) {
      upstream.respond = () => scenario.body(modelId);
      const before = upstream.requests.length;
      const executions = [];
      const tool = {
        name: "record_note",
        description: "records a note",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        execute: async (_id, args) => {
          executions.push(args);
          return { content: [{ type: "text", text: `recorded: ${args.text}` }], details: {}, terminate: true };
        },
      };
      const config = {
        model,
        apiKey: "fake-key",
        convertToLlm: async (messages) => messages,
      };

      // Mirrors coding-agent: the agent loop runs a turn; on agent_end the session decides
      // whether to retry (agent-session.ts:1291 _willRetryAfterAgentEnd) and restarts the
      // assistant turn with the same context. Retry backoff is skipped (delay is not the
      // variable under test).
      let attempts = 0;
      let lastAssistant;
      const prompt = { role: "user", content: [{ type: "text", text: "please record a note" }], timestamp: Date.now() };
      const history = [];
      let context = { messages: [], tools: [tool] };
      let retried = false;
      for (;;) {
        attempts++;
        // first turn: agentLoop; a retry continues the existing context (agent-session.ts does
        // not re-send the prompt, it restarts the interrupted assistant turn)
        const messages =
          attempts === 1
            ? await runAgentLoop([prompt], context, config, () => {}, undefined, streamSimple)
            : await runAgentLoopContinue(context, config, () => {}, undefined, streamSimple);
        const assistant = [...messages].reverse().find((m) => m.role === "assistant");
        lastAssistant = assistant;
        // the session's retry rule, verbatim: settings.enabled && attempt < maxRetries && retryable
        const retryable = assistant ? isRetryableAssistantError(assistant) : false;
        if (!retryable || attempts > MAX_RETRIES) break;
        retried = true;
        // restart the turn on the accumulated context, without the failed assistant message
        history.push(...messages);
        while (history.length > 0 && history[history.length - 1].role === "assistant") history.pop();
        context = { ...context, messages: [...history] };
      }

      rows.push({
        scenario: scenario.id,
        label: scenario.label,
        requests: upstream.requests.length - before,
        toolExecuted: executions.length > 0,
        toolExecutionCount: executions.length,
        retried,
        stopReason: lastAssistant?.stopReason,
        errorMessage: lastAssistant?.errorMessage,
        retryable: lastAssistant ? isRetryableAssistantError(lastAssistant) : false,
        toolCallsInMessage: (lastAssistant?.content ?? []).filter((c) => c.type === "toolCall").length,
      });
    }

    console.log(`\n=== pi ${TAG} vs silent-mid-stream upstream (fake Anthropic SSE, real pi code) ===\n`);
    for (const r of rows) {
      console.log(`[${r.scenario}] ${r.label}`);
      console.log(`  requests          : ${r.requests}`);
      console.log(`  tool executed     : ${r.toolExecuted} (x${r.toolExecutionCount})`);
      console.log(`  toolCall in msg   : ${r.toolCallsInMessage}`);
      console.log(`  stopReason        : ${r.stopReason}`);
      console.log(`  isRetryable       : ${r.retryable}`);
      console.log(`  errorMessage      : ${JSON.stringify(r.errorMessage)}`);
      console.log("");
    }
    console.log("JSON " + JSON.stringify(rows));

    // assertions: this script is only useful if the control group proves the harness can
    // drive a tool to execution and the failure shapes reproduce the production symptom.
    const byId = Object.fromEntries(rows.map((r) => [r.scenario, r]));
    const problems = [];
    if (!(byId.E.toolExecuted && byId.E.requests === 1)) problems.push("E control: tool did not execute on a clean stream");
    if (byId.E.errorMessage) problems.push("E control: errorMessage set on a clean stream");
    for (const id of ["A", "B", "C", "D", "F"]) {
      if (byId[id].toolExecuted) problems.push(`${id}: tool executed although the stream never ended`);
    }
    if (problems.length > 0) {
      console.error("ASSERTION FAILURES:\n" + problems.join("\n"));
      exitCode = 1;
    }
  } finally {
    for (const fn of cleanup) await fn().catch(() => {});
    fs.rmSync(tree, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

main().catch((e) => {
  console.error("harness failed:", e);
  process.exit(1);
});
