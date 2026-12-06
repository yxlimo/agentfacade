// lib/agent.ts — 谁发来的请求。
//
// 面板的用量记录里要能看出这是哪个 agent 打的（pi、opencode、dsh……），
// 所以从请求头里认。
//
// 认得出来的：
//
//   pi        user-agent: pi/1.4.0 (linux; node/v24.21.0; x64)
//   opencode  user-agent: opencode/latest/2.1.3/cli
//             x-opencode-client: cli
//
// 认不出来的就报头里的第一个词（curl、node、Mozilla……），再认不出来就是
// unknown。总比空着强。

// 请求头这个形状归 lib/system/forward-headers.ts —— 转发层（头模板注入）也要用，
// 放在这里的话那条路径就反过来引 route 了。
import type { HeaderBag } from "../system/forward-headers.ts";

/** 认出来的 agent。 */
export interface AgentInfo {
  /** 归一后的名字：pi、opencode、dsh…… */
  name: string;
  /** 头里带的版本（认得出来才有）。 */
  version: string;
  /** 原始的 user-agent。 */
  userAgent: string;
}

/** 取一个头（大小写不敏感）。 */
function header(headers: HeaderBag, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return String(value[0] ?? "");
    if (value === undefined) return "";
    return String(value);
  }
  return "";
}

/**
 * 从 user-agent 里抠出版本。
 *
 * 找第一个像版本号的那段：pi/1.4.0 (…) → 1.4.0；
 * opencode/latest/2.1.3/cli → 2.1.3（latest 不是版本）。
 */
function versionOf(ua: string): string {
  const m = /(?:^|[/\s])(\d[\w.+-]*)/.exec(ua);
  return m ? m[1] : "";
}

/** 认一个 agent。 */
export function detectAgent(headers: HeaderBag): AgentInfo {
  const ua = header(headers, "user-agent");
  const opencodeClient = header(headers, "x-opencode-client");

  // opencode 自己带这个头，认它最准（它的 user-agent 里还带版本和形态）。
  if (opencodeClient) {
    const version = versionOf(ua);
    return { name: "opencode", version, userAgent: ua };
  }
  if (/^pi\//i.test(ua)) {
    return { name: "pi", version: versionOf(ua), userAgent: ua };
  }
  if (/opencode/i.test(ua)) {
    return { name: "opencode", version: versionOf(ua), userAgent: ua };
  }
  if (/\bdsh\b|harness/i.test(ua)) {
    return { name: "dsh", version: versionOf(ua), userAgent: ua };
  }
  if (/^curl\//i.test(ua)) {
    return { name: "curl", version: versionOf(ua), userAgent: ua };
  }
  if (!ua) {
    return { name: "unknown", version: "", userAgent: "" };
  }
  // 认不出来：报头里的第一个词，别把整个 user-agent 塞进一列。
  const first = ua.split(/[\s/]/)[0] || "unknown";
  return { name: first.slice(0, 24), version: versionOf(ua), userAgent: ua };
}

/** 一次请求属于哪个会话。 */
export interface SessionInfo {
  /** 会话 id。认不出来就是空的。 */
  sessionId: string;
  /** 父会话 id。只有 opencode 的子代理有。 */
  parentSessionId: string;
  /** 会话名（客户端带的名字：session_name，网关前缀头兜底）。认不出来就是空串。 */
  sessionName: string;
  /**
   * 子代理的 agent 名（be-match、reviewer……）。
   *
   * 子代理的会话 id 每次运行都不同（`defaultContext: fresh` 的子代理每次
   * 都是全新会话），所以 agent 名才是跨运行能聚合的那一维。
   */
  agentName: string;
}

/**
 * 从头里认出会话。
 *
 * 头名按"谁写的"分：
 *
 *   x-opencode-session-id         opencode 自己的会话
 *   x-opencode-parent-session-id  opencode 的父会话（子代理才有）
 *   x-pi-session-id               pi 扩展写的子会话 id（在 pi 自己的命名空间里，
 *                                 不占用 opencode 的）
 *   x-parent-session-id           父会话，中性拼法：opencode 原生也用这个，
 *                                 语义相同，两边共用
 *   x-agent-name                  agent 名，中性，两边共用
 *   x-session-affinity / x-session-id   pi 自己的会话头
 *   session_id                          OpenAI 风格的裸名拼法
 *   parent_session_id                  父会话的裸名拼法
 *   session_name                       会话名，OpenAI 风格的裸名拼法
 *   agentfacade_session_id / agentfacade_parent_session_id /
 *   agentfacade_session_name           网关自己的前缀头，只在裸名都没有时兜底
 *
 * 顺序有讲究：pi 的子代理上，pi-subagents 会把 `x-session-affinity` 改写成
 * **父**会话的 id（为了让请求继续命中父会话的提示缓存），所以子会话 id 必须
 * 先从 `x-pi-session-id` 取，否则子代理的会话会被记成父会话。
 */
export function detectSession(headers: HeaderBag): SessionInfo {
  const sessionId =
    header(headers, "x-opencode-session-id") ||
    header(headers, "x-pi-session-id") ||
    header(headers, "x-session-id") ||
    header(headers, "x-session-affinity") ||
    header(headers, "session_id") ||
    header(headers, "agentfacade_session_id") ||
    "";
  const parentSessionId =
    header(headers, "x-parent-session-id") ||
    header(headers, "x-opencode-parent-session-id") ||
    header(headers, "parent_session_id") ||
    header(headers, "agentfacade_parent_session_id") ||
    "";
  // agent 名是子代理那侧给的（pi 的会话头扩展写这个头）。
  const agentName = header(headers, "x-agent-name") || "";
  // 会话名是客户端带的（OpenAI 风格的裸名，网关前缀头兜底）。
  const sessionName = header(headers, "session_name") || header(headers, "agentfacade_session_name") || "";
  return {
    sessionId: sessionId.slice(0, 128),
    parentSessionId: parentSessionId.slice(0, 128),
    sessionName: sessionName.slice(0, 64),
    agentName: agentName.slice(0, 64),
  };
}

