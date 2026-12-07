// lib/account/token-fingerprint.ts — a token's mask for logs and the panel.
//
// 为什么在 account：主语是**凭据**（露哪几位、多长），不是「一次请求」也不是
// 「一个平台行」。它是纯函数，用它的地方横跨几层（各家登录件、凭据表读取件、
// 会话存储、面板的凭据视图），但那说的是引用分布，不是归属。
//
// 谁在读我（跨目录的值引）：
//   · lib/platform/credentials.ts —— 面板那条凭据视图的 `fingerprint` 就是它。
//     平台读账号的凭据事实是设计使然：视图装配在平台，事实在账号。
//   · 各家的登录/刷新件与 lib/kinds 的两种开放平台 —— 日志里只留前几位。

/** A token is a secret; logs only ever carry its first few characters. */
export function tokenFingerprint(token: string): string {
  return token ? `${token.slice(0, 10)}…(${token.length})` : "(empty)";
}
