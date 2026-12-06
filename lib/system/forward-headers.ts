// lib/system/forward-headers.ts — 开放 API 平台能看到的客户端头。
//
// 为什么在 system 而不是 route：把客户端的头透传给上游，是网关发请求这件事的
// 一部分，跟路由选谁无关。路由要它（转发路径）、system 也要它（头模板盖在上面
// 之前先透传一层），两边都往下看同一个叶子，就没有反向依赖。

/** 请求头。键名小写。 */
export type HeaderBag = Record<string, string | string[] | undefined>;

/**
 * 开放 API 平台能看到的客户端头：原样转发，只摘掉网关自己的那几个。
 *
 * 模拟客户端的那几条上游（Qoder、WorkBuddy、MiniMax Code、ZCode）不走这里
 * —— 它们按客户端的样子重建请求，头是挑出来逐个写死的。开放 API 平台（MiniMax
 * 开放平台、TokenRhythm、SenseNova、书生·端砚）是原样转发的，所以这里用反向
 * 名单：正向列举每多出一个上游认的拼法就得回来补一次，漏一次的表现是上游回
 * 「你没带这个头」，而客户端明明带了 —— opencode 的 Zen 缺 `x-opencode-session`
 * 就回 400 MissingSessionID，网关当时枚举了五种拼法，就是不认识这一个。
 *
 * 摘掉的都是网关自己的：
 *
 *   authorization、x-api-key   网关要换成账号自己的 key；x-api-key 是 Anthropic
 *                              方言的客户端用来带网关 key 的，转发出去就等于把
 *                              网关的凭据送给上游
 *   host、content-length       请求是网关重发的，这两个得对得上网关发出去的那条
 *   cookie                     客户端给网关的，不是给上游的
 *   accept-encoding            压缩方式由传输层自己定
 *   connection、keep-alive、proxy-authorization、proxy-authenticate、te、
 *   trailer、transfer-encoding、upgrade
 *                              逐跳头，只管一条连接，不能跟着跨这一跳
 *   agentfacade_*          网关自己加的内部头（会话兜底那批），不回传给上游
 */
const GATEWAY_OWN_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "cookie",
  "accept-encoding",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** 头值的上限：够放 user-agent 与各种 trace id，又不给日志和上游送大块数据。 */
const MAX_HEADER_VALUE = 200;

export function clientForwardHeaders(headers: HeaderBag): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (GATEWAY_OWN_HEADERS.has(key)) continue;
    // 网关自己加的 agentfacade_* 头是内部信息，不回传给上游。
    if (key.startsWith("agentfacade_")) continue;
    const text = Array.isArray(value) ? value.join(", ") : value;
    if (!text) continue;
    out[key] = text.slice(0, MAX_HEADER_VALUE);
  }
  return out;
}
