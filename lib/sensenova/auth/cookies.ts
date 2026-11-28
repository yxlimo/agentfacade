// lib/sensenova/auth/cookies.ts — cookie 的读法与那个按域名分的罐子。

/** 从 Set-Cookie 列表里取出一个 cookie 的值。 */
export function cookieValue(setCookies: string[], name: string): string {
  for (const line of setCookies) {
    const pair = line.split(";")[0] ?? "";
    if (!pair.startsWith(`${name}=`)) continue;
    return pair.slice(name.length + 1);
  }
  return "";
}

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

/**
 * 一个按域名分的 cookie 罐子。
 *
 * 登录这条链要经过两个域名：控制台（platform）和身份服务（iam）。cookie
 * 是跟着域名走的，把控制台的会话 cookie 发给身份服务没有必要，所以按域名
 * 分开放。
 */
export class CookieJar {
  private byHost = new Map<string, Map<string, string>>();

  /** 把回答里的 Set-Cookie 收进来。 */
  remember(res: Response, url: string): void {
    const host = hostOf(url);
    if (!this.byHost.has(host)) this.byHost.set(host, new Map());
    const jar = this.byHost.get(host)!;
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const pair = line.split(";")[0] ?? "";
      const index = pair.indexOf("=");
      if (index <= 0) continue;
      jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  /** 某个地址该带哪些 cookie。 */
  forUrl(url: string): string {
    const jar = this.byHost.get(hostOf(url));
    if (!jar?.size) return "";
    return cookieHeader([...jar.entries()].map(([k, v]) => `${k}=${v}`));
  }

  /** 全部 cookie（存进会话时用）。 */
  all(): string {
    const out: string[] = [];
    for (const jar of this.byHost.values()) {
      for (const [k, v] of jar.entries()) out.push(`${k}=${v}`);
    }
    return cookieHeader(out);
  }
}

/** 一个地址的域名。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
