// lib/core/token-fingerprint.ts — a token's mask for logs and the panel.
//
// 为什么在 core：掩码是个纯函数，用它的地方横跨上下几层 —— 各平台的登录件、
// 会话存储、凭据表读取件。它跟「凭据」这个领域有关，但跟 account 这一层的
// 行为无关，所以放在最底下，谁都往下看。

/** A token is a secret; logs only ever carry its first few characters. */
export function tokenFingerprint(token: string): string {
  return token ? `${token.slice(0, 10)}…(${token.length})` : "(empty)";
}
