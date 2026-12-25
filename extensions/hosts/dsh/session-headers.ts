// dsh 的 provider profile 只收静态 headers，放不下「每会话不同」的 id；
// dsh 的 provider profile 只收静态 headers，放不下「每会话不同」的 id；
// 能拿到 request.sessionId 的只有请求级钩子，所以会话身份按请求在这里写。
// 父会话 id 在这个上下文里没有（request 只有 provider/model/sessionId/purpose/baseURL），
// 取不到就不写 —— 不编一个出来。
//
// 名字与 role 同样分开：request 上若带 sessionName（真实标题）就写 session-name 头，
// 带 agent（正在干活的 agent）就写 subagent-role 头；两个格子互不替代，
// 没有来源时两格都不写，绝不拿 agent 名冒充会话标题。

import { buildSessionHeaders } from "../../core/session-headers.ts";

/** dsh 传给请求级钩子的 request：只声明本插件读取的字段 */
export interface DshRequestHeadersRequest {
  readonly sessionId?: unknown;
  /** 本次请求发往的 provider 名（路由名）：用来判断是不是发往我们这条线路 */
  readonly provider?: unknown;
  /** 会话真实标题（若 dsh 提供）；任意 Unicode，core 负责归一化 + percent-encoding */
  readonly sessionName?: unknown;
  /** 正在干活的 agent（若 dsh 提供）；进 subagent-role 头，不冒充会话名 */
  readonly agent?: unknown;
}

/** waterfall 监听器：同步执行、必须返回本次请求自己的 Headers */
export type DshRequestHeadersListener = (
  request: DshRequestHeadersRequest,
  headers: Headers,
  next: () => Headers,
) => Headers;

/** cordis 的 ctx.on：类型包不在依赖里，只声明本插件用到的形状 */
export interface DshEventHost {
  on?: (
    name: string,
    listener: DshRequestHeadersListener,
    options?: { global?: boolean; prepend?: boolean },
  ) => unknown;
}

const EVENT_NAME = "llm-pi-ai/request-headers";

/**
 * 注册请求级会话头；没有 ctx.on 的环境（测试、旧版运行时）安静跳过。
 *
 * providerName 从 index.ts 传进来：只有发往这个 provider 的请求才带会话头。
 */
export function registerSessionHeaders(ctx: DshEventHost, providerName: string): void {
  if (typeof ctx?.on !== "function") return;
  ctx.on(
    EVENT_NAME,
    (request, _headers, next) => {
      // next() 只能走一次：它在瀑布里代表「剩下的监听器」。写在 try 里会让 set 失败时
      // 重跑一遍瀑布，等于下游监听器执行两次。所以先过瀑布，再补自己这一格头。
      const out = next();
      try {
        // 每格独立：有 sessionId 写 id，有 sessionName 写名字，有 agent 写 role
        const extra = buildSessionHeaders(
          { sessionId: request?.sessionId, sessionName: request?.sessionName, subagentRole: request?.agent },
          { id: request?.provider, name: providerName },
        );
        for (const [key, value] of Object.entries(extra)) out.set(key, value);
      } catch {
        // 头写不进去就少一个头；抛错会让 dsh 把整次调用判成 REQUEST_HEADERS 失败，
        // 而会话头只是附加信息，不值得让模型请求失败。
      }
      return out;
    },
    { global: true },
  );
}
