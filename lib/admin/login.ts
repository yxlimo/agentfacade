// lib/admin/login.ts — 面板的登录授权。
//
// 一次登录 = 一个本地会话（cache 表里的一行）+ 一个后台轮询。
//
// 「回调到面板」对所有上游都不成立（授权页不认第三方的 redirect_uri），
// 所以统一是：服务端发起 → 面板把链接给用户 → 后端在后台轮询 → 凭据落库。
//
// 会话放在 cache 表里而不是内存：用户在授权页上点了「同意」，回来发现会话
// 没了，白点一次。cache 表是同一个 0600 的 SQLite 文件，多进程共享。
//
// 半凭据（device_code / code_verifier / nonce / machine_token / state）存在
// 这一行里，一个都不进日志。

/** 面板按它决定画什么。定义在 lib/account/login-flow.ts，这里只是转出去。 */
export type { LoginMethod } from "../account/login-flow.ts";

export {
  beginLogin,
  cancelLogin,
  forgetLogins,
  getLoginStatus,
} from "./login/sessions.ts";
export type { LoginStatus, StoredLogin } from "./login/sessions.ts";
export { exchangeLoginCode, importLoginToken } from "./login/exchange.ts";
export { loginActivity } from "./login/activity.ts";
export { loginWithPassword } from "./login/password.ts";
export type { PasswordLoginResult } from "./login/password.ts";
