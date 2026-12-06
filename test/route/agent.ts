// test/route/agent.ts — 从请求头认出是谁发来的，以及请求属于哪个会话。
//
//   node --experimental-strip-types test/route/agent.ts
//
// 头是从真的客户端抓的：pi 发 user-agent: pi/1.4.0 (linux; node/…)，
// opencode 发 user-agent: opencode/latest/2.1.3/cli 外加 x-opencode-client。
//
// 各客户端发的会话头不一样（见下面的「会话头」一节）：
//   opencode  x-opencode-session-id
//             x-opencode-session           上游（Zen）按这个名字读会话
//             x-opencode-parent-session-id   子代理才有
//             x-session-affinity / X-Session-Id
//   pi        x-session-id                  要开 compat.sendSessionAffinityHeaders
//             x-pi-session-id               扩展写的子会话 id
//             x-parent-session-id           中性拼法，两边共用
//             x-agent-name                  中性，两边共用
//
// pi 自己没有父会话的概念：它的子代理跑在服务端，头上分不出来 —— 靠扩展
// 补上。

import { detectAgent, detectSession } from "../../lib/route/agent.ts";
import { clientForwardHeaders } from "../../lib/system/forward-headers.ts";
import { check, finish } from "../shared/harness.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agent-check-"));


console.log("");
console.log("认得出来的");

// pi 抓包：user-agent: pi/1.4.0 (linux; node/v24.21.0; x64)
const pi = detectAgent({
  "user-agent": "pi/1.4.0 (linux; node/v24.21.0; x64)",
  "x-stainless-package-version": "0.129.0",
  "anthropic-version": "2023-06-01",
});
check("pi 认得出来", pi.name === "pi", pi.name);
check("pi 的版本在头里", pi.version === "1.4.0", pi.version);
check("原始的 user-agent 留着", pi.userAgent.startsWith("pi/1.4.0"));

// opencode 抓包：user-agent: opencode/latest/2.1.3/cli + x-opencode-client: cli
const opencode = detectAgent({
  "user-agent": "opencode/latest/2.1.3/cli",
  "x-opencode-client": "cli",
  "x-opencode-session": "ses_abc",
});
check("opencode 认得出来", opencode.name === "opencode", opencode.name);
check("opencode 的版本在头里", opencode.version === "2.1.3", opencode.version);

// 键名的大小写不该有影响。
const upper = detectAgent({ "User-Agent": "pi/1.4.0 (linux)" });
check("键名大写也认", upper.name === "pi", upper.name);

// 头是数组的时候取第一个。
const array = detectAgent({ "user-agent": ["curl/8.5.0", "curl/8.4.0"] });
check("数组的头取第一个", array.name === "curl", array.name);

console.log("");
console.log("认不出来的");

const curl = detectAgent({ "user-agent": "curl/8.5.0" });
check("curl 报 curl", curl.name === "curl", curl.name);

const node = detectAgent({ "user-agent": "node" });
check("没版本也能报", node.name === "node", node.name);

const empty = detectAgent({});
check("没有头是 unknown", empty.name === "unknown", empty.name);

const browser = detectAgent({ "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/140" });
check("浏览器报第一个词", browser.name === "Mozilla", browser.name);

console.log("");
console.log("会话头");

// 1. 只有 OpenAI 风格的裸名三个头：三个字段都读到。
const bare = detectSession({
  "session_id": "sess-bare",
  "parent_session_id": "par-bare",
  "session_name": "bare-name",
});
check(
  "裸名三个头都读到",
  bare.sessionId === "sess-bare" && bare.parentSessionId === "par-bare" && bare.sessionName === "bare-name",
  `${bare.sessionId}|${bare.parentSessionId}|${bare.sessionName}`,
);

// 2. 只有网关前缀那三个：值取自前缀头，证明兜底链接上了。
const prefixed = detectSession({
  "agentfacade_session_id": "sess-prefix",
  "agentfacade_parent_session_id": "par-prefix",
  "agentfacade_session_name": "prefix-name",
});
check(
  "前缀头兜底：三个字段都读到，值取自前缀头",
  prefixed.sessionId === "sess-prefix" && prefixed.parentSessionId === "par-prefix" && prefixed.sessionName === "prefix-name",
  `${prefixed.sessionId}|${prefixed.parentSessionId}|${prefixed.sessionName}`,
);

// 3. 两套都有：裸名优先，前缀只做兜底。
const both = detectSession({
  "session_id": "sess-bare",
  "parent_session_id": "par-bare",
  "session_name": "bare-name",
  "agentfacade_session_id": "sess-prefix",
  "agentfacade_parent_session_id": "par-prefix",
  "agentfacade_session_name": "prefix-name",
});
check(
  "两套都有时裸名优先",
  both.sessionId === "sess-bare" && both.parentSessionId === "par-bare" && both.sessionName === "bare-name",
  `${both.sessionId}|${both.parentSessionId}|${both.sessionName}`,
);

// 5. 新补的 session_id 不许插队到既有链（x-session-id）前面。
const priority = detectSession({
  "x-session-id": "from-x-session-id",
  "session_id": "from-session-id",
});
check("并存时按既有优先级取 x-session-id", priority.sessionId === "from-x-session-id", priority.sessionId);

// 会话名是名字字段，截断线与 agentName 一致（64）。
const longName = detectSession({ "session_name": "n".repeat(100) });
check("会话名按 64 截断", longName.sessionName === "n".repeat(64), `len=${longName.sessionName.length}`);

console.log("");
console.log("转发头过滤");

// 4. agentfacade_ 前缀的头一个都不外发，裸名三个照旧透传。
const forwarded = clientForwardHeaders({
  "agentfacade_session_id": "sess-prefix",
  "agentfacade_parent_session_id": "par-prefix",
  "agentfacade_session_name": "prefix-name",
  "session_id": "sess-bare",
  "parent_session_id": "par-bare",
  "session_name": "bare-name",
});
check(
  "agentfacade_ 前缀的三个头都不转发",
  !("agentfacade_session_id" in forwarded) && !("agentfacade_parent_session_id" in forwarded) && !("agentfacade_session_name" in forwarded),
  JSON.stringify(Object.keys(forwarded)),
);
check(
  "裸名三个头照旧透传",
  forwarded["session_id"] === "sess-bare" && forwarded["parent_session_id"] === "par-bare" && forwarded["session_name"] === "bare-name",
  JSON.stringify(forwarded),
);

// 精确名单照旧生效，前缀规则与它并存（键名大小写不敏感）。
const mixed = clientForwardHeaders({
  "authorization": "Bearer gateway-key",
  "AgentFacade_Session_Id": "sess-mixed",
  "session_id": "sess-bare",
});
check(
  "精确名单照旧：authorization 与前缀头都摘掉",
  !("authorization" in mixed) && !("agentfacade_session_id" in mixed) && mixed["session_id"] === "sess-bare",
  JSON.stringify(mixed),
);

console.log("");
console.log("透传：普通客户端头照旧，授权头摘掉");
{
  const passthrough = clientForwardHeaders({
    "content-type": "application/json",
    "x-custom-fwd": "keep-me",
    authorization: "Bearer secret", // 网关自己的头要摘掉
  });
  check("普通客户端头透传", passthrough["x-custom-fwd"] === "keep-me", JSON.stringify(passthrough));
  check("authorization 不透传", passthrough["authorization"] === undefined, JSON.stringify(passthrough));
}
console.log("");
console.log("会话头：各家客户端的拼法");

// 键名统一成小写：上游按名字读头，客户端发的大小写不统一
const lower = (h: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
};

console.log("opencode");

const oc = lower({
  "x-opencode-client": "cli",
  "x-opencode-session-id": "ses_abc123",
  "x-opencode-parent-session-id": "ses_parent",
});
check("认出会话", detectSession(oc).sessionId === "ses_abc123", detectSession(oc).sessionId);
check("认出父会话", detectSession(oc).parentSessionId === "ses_parent", detectSession(oc).parentSessionId);

console.log("");
console.log("pi 的子代理（扩展写的头）");

// pi-subagents 把 x-session-affinity 改写成父会话的 id（为了命中父会话的
// 提示缓存），所以子会话 id 必须从 x-pi-session-id 取。
const piSub = lower({
  "user-agent": "pi/1.4.0",
  "x-session-affinity": "ses_parent",
  "x-pi-session-id": "ses_child",
  "x-parent-session-id": "ses_parent",
  "x-agent-name": "be-match",
});
check("子会话 id 认 x-pi-session-id", detectSession(piSub).sessionId === "ses_child", detectSession(piSub).sessionId);
check("父会话认 x-parent-session-id", detectSession(piSub).parentSessionId === "ses_parent", detectSession(piSub).parentSessionId);
check("agent 名认 x-agent-name", detectSession(piSub).agentName === "be-match", detectSession(piSub).agentName);
check(
  "x-pi-session-id 会跟着转发",
  clientForwardHeaders(piSub)["x-pi-session-id"] === "ses_child",
  JSON.stringify(clientForwardHeaders(piSub)),
);

console.log("");
console.log("子代理的 agent 名");

const sub = lower({
  "x-opencode-session-id": "ses_child",
  "x-opencode-parent-session-id": "ses_parent",
  "x-agent-name": "be-match",
});
check("认出 agent 名", detectSession(sub).agentName === "be-match", detectSession(sub).agentName);
check("子会话 id 优先于别的拼法", detectSession(sub).sessionId === "ses_child");
check("没有 agent 名就是空的", detectSession(oc).agentName === "");

const ocMain = lower({
  "x-opencode-client": "cli",
  "x-opencode-session-id": "ses_main",
});
check(
  "主代理没有父会话",
  detectSession(ocMain).parentSessionId === "",
  detectSession(ocMain).parentSessionId,
);

console.log("");
console.log("pi");

const piSession = lower({ "x-session-id": "pi-session-1" });
check("认出会话", detectSession(piSession).sessionId === "pi-session-1", detectSession(piSession).sessionId);
check("没有父会话", detectSession(piSession).parentSessionId === "");

const affinity = lower({ "x-session-affinity": "aff-1" });
check("另一套拼法也认", detectSession(affinity).sessionId === "aff-1", detectSession(affinity).sessionId);

console.log("");
console.log("认不出来");

const none = lower({ "user-agent": "curl/8" });
check("没有会话头就是空", detectSession(none).sessionId === "");
check("没有会话头就没有父会话", detectSession(none).parentSessionId === "");

console.log("");
console.log("转给开放平台的头");

const forwardedSession = clientForwardHeaders(oc);
const withAgent = clientForwardHeaders(sub);
check(
  "agent 名跟着走",
  withAgent["x-agent-name"] === "be-match",
  JSON.stringify(withAgent),
);
check(
  "会话头跟着走",
  forwardedSession["x-opencode-session-id"] === "ses_abc123" &&
    forwardedSession["x-opencode-parent-session-id"] === "ses_parent",
  JSON.stringify(forwardedSession),
);
// 开放平台原样转发：客户端发什么就跟什么，只摘网关自己的那几个。正向列举
// 会话头的老口径已经不在了 —— 上游读的名字与我们枚举的那几个无关。
const kept = clientForwardHeaders(
  lower({
    authorization: "Bearer secret",
    "x-api-key": "gateway-key",
    host: "proxy.local",
    "content-length": "42",
    connection: "keep-alive",
    "accept-encoding": "gzip",
    cookie: "buddy=1",
    "user-agent": "opencode/latest/2.1.3/cli",
    "x-opencode-session": "ses_zen",
    "x-foo-bar": "kept",
    "x-session-affinity": "aff-1",
  }),
);
check(
  "留下的正好是客户端自己的那几个头",
  JSON.stringify(Object.keys(kept).sort()) ===
    JSON.stringify(["user-agent", "x-foo-bar", "x-opencode-session", "x-session-affinity"]),
  JSON.stringify(kept),
);
check("上游读的那个会话名跟着走", kept["x-opencode-session"] === "ses_zen", JSON.stringify(kept));
check("没见过的名字也原样过去", kept["x-foo-bar"] === "kept", JSON.stringify(kept));
check(
  "摘掉 authorization 与 x-api-key（网关的凭据）",
  !("authorization" in kept) && !("x-api-key" in kept),
  JSON.stringify(kept),
);
check(
  "摘掉 host 与 content-length（得对上网关发出去的那条）",
  !("host" in kept) && !("content-length" in kept),
  JSON.stringify(kept),
);
check(
  "摘掉逐跳头、cookie、accept-encoding",
  !("connection" in kept) && !("cookie" in kept) && !("accept-encoding" in kept),
  JSON.stringify(kept),
);
// 上游按名字读头：键的大小写不归一，它会以为客户端没带
const upperName = clientForwardHeaders({ "X-Opencode-Session": "ses_1" });
check("键名统一成小写", upperName["x-opencode-session"] === "ses_1", JSON.stringify(upperName));
check(
  "重复的头拼成一行",
  clientForwardHeaders({ "x-multi": ["a", "b"] })["x-multi"] === "a, b",
  JSON.stringify(clientForwardHeaders({ "x-multi": ["a", "b"] })),
);
check(
  "头值截到 200 字符",
  clientForwardHeaders({ "x-long": "x".repeat(500) })["x-long"].length === 200,
  String(clientForwardHeaders({ "x-long": "x".repeat(500) })["x-long"].length),
);

finish();
