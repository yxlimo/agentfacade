// lib/intern-ai/auth/http.ts — fetch 的统一超时、浏览器的 UA 与读法，加上 Set-Cookie 列表变 Cookie 头。

/** 一次 fetch 的统一超时。控制台接口不快，但也不该无限等。 */
export const TIMEOUT_MS = 20_000;

/** 浏览器用的 UA。平台对 UA 很敏感（headless 会被判风控）。 */
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

/** 读一个 JSON 响应，读不出来就当它没有内容。 */
export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}

// —— 以下从 cookies.ts 并进来 ——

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
