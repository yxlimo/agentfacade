// lib/intern-ai/auth.ts — 登录、换授权码、存会话。
//
// intern-ai 自己不收账号密码：账号在 openxlab（sso.openxlab.org.cn），登录成
// 功以后，SSO 发一个 `uaa-token` 的会话 cookie；Discovery 子站再拿这个 cookie
// 去换自己的 token（就是控制台接口要的那个 Bearer token）。
//
// 所以登录是三段，不是一段：
//
//   ① POST {sso}/gw/uaa-be/api/v1/cipher/getPubKey   → 拿 RSA 公钥
//   ② POST {sso}/gw/uaa-be/api/v1/login/byAccount      → 账号密码换 SSO 会话
//      （密码要先用公钥加密；而且这一步要过一次人机校验，见下）
//   ③ POST {sso}/gw/uaa-be/api/v1/internal/auth        → 换应用授权码
//      POST {discovery}/api/user-center/v1/users/auth   → 授权码换子站 token
//
// 关于人机校验，这是本次调研最要紧的一条结论：
//
//   ② 这一步服务端**强制**要人机校验的三个头（captchaVerifyParam / sceneId /
//   prefix）。不带就回 msgCode=B0501「Human verification failed」；带一个假的
//   也回 B0501。这不是客户端的礼貌，是服务端的硬要求——绕过它不是「换个请求
//   形状」能解决的。
//
//   平台用的是阿里云的「无感验证」：页面上一个「确认您不是机器人」的勾选框，
//   背后是风控打分。真人点一下就能过。自动化浏览器（哪怕把 navigator.webdriver
//   改成 false、把 UA 里的 HeadlessChrome 抹掉、鼠标轨迹做成弧线）仍然被判
//   F001。所以这一段**必须有人在浏览器里点一下**。
//
//   因此本模块不假装自己能登录。它做的是：
//     - 把 ①②③ 的每一步都实现了，形状和真前端一模一样；
//     - 人机校验的三个值可以由外部传进来（浏览器辅助的那一次），传进来就
//       能一路跑完；
//     - 拿不到人机校验时，报一个说人话的错，而不是含糊的 401。
//
// 会话存在数据库里（lib/store.ts 的 secrets 表），跟别的上游一样。
// 刷新走 lib/session.ts 的锁：两个进程同时登录会把会话搅乱。
//
// 实现拆在 ./auth/ 下面（errors / http / cookies / crypto / token / session /
// sso / login / status）。这个文件只把导出面原样端出去：调用方照旧从这里
// import，函数名与签名一个没动。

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
export type { InternAiSession, StoredAccount } from "./auth/session.ts";

export { InternAiError, classify } from "./auth/errors.ts";
export type { InternAiErrorKind } from "./auth/errors.ts";

export { encryptSecret, pemFromRawPublicKey } from "./auth/crypto.ts";

export { ssoUidFromToken, tokenExpiryMs } from "./auth/token.ts";

export { captchaHeaders, loginBody, ssoAuthorizationCode, ssoLogin, ssoPublicKey } from "./auth/sso.ts";
export type { InternAiCaptcha } from "./auth/sso.ts";

export { exchangeCode, importToken, login } from "./auth/login.ts";
export type { InternAiLoginOptions } from "./auth/login.ts";

export { internAiStatus } from "./auth/status.ts";

export { cookieHeader } from "./auth/cookies.ts";
