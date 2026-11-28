// lib/sensenova/auth.ts — 登录、拿会话、换 token。
//
// SenseNova 的登录不是「一个 POST 换 token」，是一条四步的链：
//
//   1. GET  {platform}/oauth2/auth?…      → 302，带出 login_challenge
//   2. POST {iam}/v1/auth/nova/login      → 账号密码换回一个「继续登录」的地址
//   3. GET  那个地址                       → 302 → 同意页 → 302 → 带 code 回来
//   4. POST {platform}/oauth2/token        → code 换 token
//
// 第 1 步和第 4 步是一对 PKCE：第 1 步送上 code_challenge，第 4 步要带上
// 当时那个 code_verifier，所以 verifier 得留着，不能每次现生成。
//
// 值得记一笔的两件事：
//
//   - 密码可以明文发。浏览器那一版会用控制台公开的 JWKS 把密码 JWE 加密
//     （is_encrypt=true），但服务端两种都收，明文那一条最省事。密码不经过
//     别人的服务器，也省掉了依赖一个会变的公钥。
//   - 没有验证码，也没有二次验证。账号密码对了就给会话。
//
// 会话存在数据库里（lib/store.ts 的 secrets 表），跟别的上游一样。
// 刷新走 lib/session.ts 的锁：refresh_token 是轮换的，两个进程同时刷新，
// 后一个拿到的就是作废的那张票。
//
// 实现拆在 ./auth/ 下面（errors / pkce / redirect / cookies / session / http /
// login / refresh / status / flow）。这个文件只把导出面原样端出去：调用方照旧
// 从这里 import，函数名与签名一个没动。

// 登录链的登记是副作用：import 这个文件就把 sensenova 那条流程登记上。
import "./auth/flow.ts";

export {
  ACCOUNT_ID,
  accountId,
  SESSION_ID,
  sessionId,
  storedAccount,
  loadSession,
  saveSession,
  clearSession,
} from "./auth/session.ts";
export type { SenseNovaSession, StoredAccount } from "./auth/session.ts";

export { SenseNovaError, classify } from "./auth/errors.ts";
export type { SenseNovaErrorKind } from "./auth/errors.ts";

export { pkcePair } from "./auth/pkce.ts";
export type { PkcePair } from "./auth/pkce.ts";

export { codeFrom, loginChallengeFrom } from "./auth/redirect.ts";

export { cookieHeader, cookieValue } from "./auth/cookies.ts";

export { login, loginBody } from "./auth/login.ts";

export { refreshSession } from "./auth/refresh.ts";

export { senseNovaStatus } from "./auth/status.ts";

export type { SenseNovaLogin } from "./auth/flow.ts";
