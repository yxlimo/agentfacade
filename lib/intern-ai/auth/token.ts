// lib/intern-ai/auth/token.ts — 从 JWT 里读出账号 id 与到期时刻。
/**
 * 从 token 里读出账号的内部 id。
 *
 * token 是 JWT（HS512），载荷里的 jti 就是 openxlab 账号 id。控制台的 cookie
 * 头要带 `ssouid=<它>`，所以登录的时候顺手取出来存着。
 *
 * 只解不验：这里只是取一个 id，不是拿它当凭据用。签名是平台自己的密钥签的，
 * 我们没有那个密钥，也不需要。
 */
export function ssoUidFromToken(token: string): string {
  const parts = token.split(".");
  if (parts.length < 2) return "";
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return String(payload?.jti ?? "");
  } catch {
    return "";
  }
}

/**
 * token 什么时候到期。
 *
 * 同样是 JWT 载荷里的 exp（unix 秒）。账号是「14 天内免登录」，所以 token 的
 * 有效期是 14 天。
 */
export function tokenExpiryMs(token: string): number {
  const parts = token.split(".");
  if (parts.length < 2) return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return Number(payload?.exp ?? 0) * 1000;
  } catch {
    return 0;
  }
}
