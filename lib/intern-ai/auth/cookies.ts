// lib/intern-ai/auth/cookies.ts — Set-Cookie 列表变成一个 Cookie 头。

/** 把 Set-Cookie 列表变成一个 Cookie 头。 */
export function cookieHeader(setCookies: string[]): string {
  const out: string[] = [];
  for (const line of setCookies) {
    const pair = line.split(";")[0] ?? "";
    if (!pair.includes("=")) continue;
    out.push(pair);
  }
  return out.join("; ");
}
