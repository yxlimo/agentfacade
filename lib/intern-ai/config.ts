// lib/intern-ai/config.ts — intern-ai 的地址和凭据，从哪里来。
//
// 这个平台是两套东西拼起来的：
//
//   openxlab.org.cn  账号体系。登录、OAuth 授权码都在那边（sso.openxlab.org.cn）。
//   intern-ai.org.cn 业务面。控制台在 discovery.intern-ai.org.cn，
//                    推理在 discovery-api.intern-ai.org.cn，额度单位是「墨点」。
//
// 曾经还有一个 Chat（浦语）子站（chat.intern-ai.org.cn）：它的推理端点现在回
// 401，账号也换不出它的 token，所以整套地址随之删掉了 —— 不要再加回来。
//
// 地址是「设置」，走 lib/system/config.ts 的读取层：环境 → 数据库 → 代码里的默认。
// 默认值是公开端点地址，不是凭据。
//
// 凭据（手机号、密码）是另一回事：它们只在这个账号名下。环境变量不再是凭据
// 的来源——它以前是，而且每读一次就把自己写回数据库，于是删掉的账号转眼又
// 有了身份。
//
// 值的读法：只按键名取（lib/core/env.ts 的白名单读取），不打印、不写进别处。

import { configString } from "../system/config.ts";

/** openxlab 的 SSO（登录、OAuth 授权码）。 */
export const INTERN_AI_SSO_BASE = configString("INTERN_AI_SSO_BASE", "https://sso.openxlab.org.cn").replace(
  /\/+$/,
  "",
);

/** SSO 后端服务（账号密码登录、换授权码）。前缀 /gw/uaa-be 是网关路由。 */
export const INTERN_AI_SSO_API_BASE = configString(
  "INTERN_AI_SSO_API_BASE",
  "https://sso.openxlab.org.cn/gw/uaa-be",
).replace(/\/+$/, "");

/** Discovery 子站的控制台前端（TokenPlan 的 key 和墨点接口都在这台机器上）。 */
export const INTERN_AI_DISCOVERY_BASE = configString(
  "INTERN_AI_DISCOVERY_BASE",
  "https://discovery.intern-ai.org.cn",
).replace(/\/+$/, "");

/** Discovery 子站的推理端点（OpenAI 方言）。 */
export const INTERN_AI_DISCOVERY_API_BASE = configString(
  "INTERN_AI_DISCOVERY_API_BASE",
  "https://discovery-api.intern-ai.org.cn/v1",
).replace(/\/+$/, "");

/** Discovery 子站个人中心（「个人中心」页面的前端）。 */
export const INTERN_AI_DISCOVERY_USERCENTER_BASE = configString(
  "INTERN_AI_DISCOVERY_USERCENTER_BASE",
  "https://discovery-usercenter.intern-ai.org.cn",
).replace(/\/+$/, "");

/**
 * Discovery 子站的 OAuth 客户端 id。
 *
 * 客户端 id 决定「授权码能换到哪个应用」：拿别的应用的 id 去换，平台会拒。
 */
export const INTERN_AI_DISCOVERY_CLIENT_ID = configString(
  "INTERN_AI_DISCOVERY_CLIENT_ID",
  "dagw07mkg1bazlxzoy31",
);

/** SSO 发的会话 cookie 名。控制台接口读它。 */
export const INTERN_AI_TOKEN_COOKIE = "uaa-token";

/**
 * 登录用的手机号与密码。
 *
 * 谁优先：显式传进来的 > 数据库里这个账号自己的那份。
 */
export function internAiCredentials(
  explicit?: { user?: string; password?: string },
  stored?: { user?: string; password?: string } | null,
): { user: string; password: string } {
  const user = explicit?.user || stored?.user || "";
  const password = explicit?.password || stored?.password || "";
  return { user, password };
}

/**
 * 登录会话的 token 与推理用的那把 key。
 *
 * 只有账号自己那一处：环境变量不是凭据来源（删掉的账号转眼又会有一把）。
 */
export function internAiToken(fallback?: string | null): string {
  return fallback || "";
}

export function internAiDiscoveryKey(fallback?: string | null): string {
  return fallback || "";
}
