// lib/sensenova/auth/http.ts — 一次 fetch 的统一超时与读法。

/** 一次 fetch 的统一超时。控制台接口不快，但也不该无限等。 */
export const TIMEOUT_MS = 20_000;

/** 发一个请求，把跳转发成「不自动跟」。 */
export async function hop(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Accept: "application/json, text/html",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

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
