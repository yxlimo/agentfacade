// test/workbuddy/transport.ts — WorkBuddy 请求体的形状、会话 id、200 里的错信封。
//
//   node --experimental-strip-types test/workbuddy/transport.ts
//
// 离线：不连上游（错信封那一段是本地造的一个 200 答复）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";

// 库第一次被问的时候才打开自己的文件，所以数据目录要指到临时的那份。
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "workbuddy-transport-"));

const { buildChatBody, conversationIdFor, aggregateStream } = await import("../../lib/workbuddy/transport.ts");

const model = {
  id: "hy3",
  display_name: "Hy3",
  credits: 0,
  context: 1000000,
  maxOutput: 32000,
  vision: false,
  tools: true,
  reasoning: true,
  onlyReasoning: false,
  efforts: ["low", "high", "max"],
  temperature: 0.9,
  topP: 1,
};

const noTools = { ...model, id: "no-tools", tools: false, efforts: [] as string[] };
console.log("");
console.log("the request body");

const body = buildChatBody(
  { model: "hy3", messages: [{ role: "user", content: "hi" }], reasoning_effort: "medium", temperature: 0.1 },
  model,
);
check("the thinking level is clamped", body.reasoning_effort === "low", String(body.reasoning_effort));
check("the caller's temperature is kept", body.temperature === 0.1);
check("the model carries no field the client does not send", !("cache_retention" in body));
check("the stream is asked for", body.stream === true);
check("the usage is asked for", body.stream_options?.include_usage === true);

const withTools = buildChatBody(
  { model: "no-tools", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function" }] },
  noTools,
);
check("a model without tools is sent no tools", !("tools" in withTools));

const defaults = buildChatBody({ model: "hy3", messages: [{ role: "user", content: "hi" }] }, model);
check("the model's own temperature is sent when the caller has none", defaults.temperature === 0.9);
check("the model's own top_p is sent when the caller has none", defaults.top_p === 1);

console.log("");
console.log("the channel check inside a 200");

// 上游有时用 200 回一个错。正文是 JSON 信封（业务码 + 说明），不是 SSE。
// 非流式那条路要认出它 —— 当成正常的帧的话，客户端收到一个空的 200 答复，
// 看着像模型答了个空，理由也没有（2026-11-03，作者复查发现）。
{
  const { aggregateStream } = await import("../../lib/workbuddy/transport.ts");
  const envelope = JSON.stringify({
    code: 11128,
    msg: "Illegal API invocation from an unapproved channel",
    requestId: "00000000-0000-4000-8000-000000000000",
  });
  const response = new Response(`data: ${envelope}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  let caught: (Error & { hint?: unknown }) | null = null;
  try {
    await aggregateStream(response, "hy3");
  } catch (e) {
    caught = e as Error & { hint?: unknown };
  }
  check("它报错了", caught !== null, String(caught));
  check("报的是上游拒了", String(caught?.message ?? "").includes("rejected"), String(caught?.message));
  const { businessCodeOf } = await import("../../lib/upstream/status.ts");
  check("业务码是 11128", businessCodeOf(caught) === 11128, String(businessCodeOf(caught)));
  check("理由留给客户端看", String(caught?.hint ?? "").includes("unapproved channel"), String(caught?.hint));
}
console.log("");
console.log("the conversation id");

const messages = [
  { role: "system", content: "You are CodeBuddy Code." },
  { role: "user", content: "the first question" },
];
const first = conversationIdFor(messages);
const grown = conversationIdFor([...messages, { role: "assistant", content: "an answer" }, { role: "user", content: "another" }]);
check("the id is the same for the same conversation", first === grown);
check("a different conversation gets a different id", first !== conversationIdFor([{ role: "user", content: "other" }]));
check("the id looks like a uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(first), first);
check("a client that brings its own id keeps it", conversationIdFor(messages, "client-id") === "client-id");

console.log("");
console.log("the thinking summary");

check("a model that thinks is asked for a summary", defaults.reasoning_summary === "auto", String(defaults.reasoning_summary));
check("a model that thinks is asked for a verbose answer", defaults.verbosity === "high", String(defaults.verbosity));

const noThinking = buildChatBody({ model: "plain", messages: [{ role: "user", content: "hi" }] }, {
  ...model,
  id: "plain",
  reasoning: false,
});
check("a model that does not think is asked for no summary", !("reasoning_summary" in noThinking));
check("a model that does not think is asked for no verbosity", !("verbosity" in noThinking));

console.log("");
console.log("the client went away");

// 插件只许报「这条流被掐断了」这个原始事实：认出「是客户端走了、不该记冷却」
// 是核心层的事（lib/upstream/forward/client-gone.ts 的 clientGoneOf）。下面钉
// 两件事：抛出来的是 abort 形状（核心层才认得出），而且不是核心层的那个错误
// —— 插件自己造一个的话，核心层就再也分不清真假。
{
  const { aggregateStream } = await import("../../lib/workbuddy/transport.ts");
  // 核心层那个错误：这里只用来证明「插件没有造它」，判据不从它取。
  const { ClientGoneError } = await import("../../lib/upstream/forward/context.ts");
  const cut = new AbortController();
  cut.abort();
  const nothing = new Response(new ReadableStream<Uint8Array>({ start: (c) => c.close() }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
  let gone: unknown = null;
  try {
    await aggregateStream(nothing, "hy3", cut.signal);
  } catch (e) {
    gone = e;
  }
  check("a stream read for a client that left reports the cut", gone !== null, String(gone));
  check(
    "the plugin reports it in the abort shape, not as its own verdict",
    (gone as { name?: unknown } | null)?.name === "AbortError",
    String((gone as Error | null)?.name),
  );
  check("the plugin does not build the core's client-gone error", !(gone instanceof ClientGoneError), String(gone));

  // 流读到一半客户端走了：上游那一帧的错不该被当成上游的失败报出去 ——
  // 报出去的还是「掐断了」，由核心层决定这意味着什么。
  const middle = new AbortController();
  const cutMidway = new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        // 这一读先以「上游的流出错」失败，信号在下一拍才掐断：catch 里
        // signal.aborted 已经为真，走的就是「掐断了」那条路。两件事的顺序
        // 不能反 —— 先掐断的话，读会以 done 收场，根本到不了那个 catch。
        c.error(new Error("socket closed"));
        queueMicrotask(() => middle.abort());
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
  let midway: unknown = null;
  try {
    await aggregateStream(cutMidway, "hy3", middle.signal);
  } catch (e) {
    midway = e;
  }
  check("a stream cut midway reports the cut", midway !== null, String(midway));
  check(
    "a cut midway is still the abort shape",
    (midway as { name?: unknown } | null)?.name === "AbortError",
    String((midway as Error | null)?.name),
  );
  check("a cut midway is not the core's client-gone error", !(midway instanceof ClientGoneError), String(midway));
}

finish();
