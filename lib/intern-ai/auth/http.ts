// lib/intern-ai/auth/http.ts — 一次 fetch 的统一超时、浏览器的 UA 与读法。

/** 一次 fetch 的统一超时。控制台接口不快，但也不该无限等。 */
export const TIMEOUT_MS = 20_000;

/** 浏览器用的 UA。平台对 UA 很敏感（headless 会被判风控）。 */
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

/** 读一个 JSON 响应，读不出来就当它没有内容。 */
export async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}
