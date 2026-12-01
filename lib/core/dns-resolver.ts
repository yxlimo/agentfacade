// lib/core/dns-resolver.ts — 可选的定制 DNS：让上游连接走指定的解析服务器。
//
// 为什么要有它：沙箱里没有可用的系统 DNS 时，测试需要一个能指过去的解析入口；
// 线上偶尔也有需要绕开本地解析器的场景。两者都只需要「换一个解析器」这一件事，
// 所以收口在这里，别在每个调用点各写一份。
//
// 不设 FACADE_DNS_SERVERS 时代码路径与之前逐字节一致：不构造拦截器，dispatcher
// 仍然是原来那个 Agent。

import dns from "node:dns";
import { isIP } from "node:net";
import { interceptors } from "undici";
/** 环境变量名：一串 host:port，逗号分隔。 */
export const DNS_SERVERS_ENV = "FACADE_DNS_SERVERS";

/** undici 的 dns 拦截器要的 lookup 形状。 */
export type DnsLookup = (
  origin: string | URL,
  opts: unknown,
  cb: (err: Error | null, addresses?: unknown) => void,
) => void;

/** undici 的 dns 拦截器：把一个 dispatcher 包一层，换掉它的解析。 */
export type DnsInterceptor = ReturnType<typeof interceptors.dns>;

/**
 * 读环境变量里的解析服务器列表。
 *
 * 没设或空串 → 空列表（调用方据此保持原样）。
 * 有一项不合法就抛错：拼错地址时静默忽略等于「以为走了定制 DNS，其实没有」，
 * 比启动失败更难查。
 */
export function dnsServersFromEnv(): string[] {
  const raw = process.env[DNS_SERVERS_ENV];
  if (!raw) return [];
  const servers: string[] = [];
  for (const piece of raw.split(",")) {
    const item = piece.trim();
    if (!item) continue;
    assertServerAddress(item);
    servers.push(item);
  }
  return servers;
}

/**
 * 一个解析服务器地址必须长成 host:port。
 *
 * 端口限定在 1-65535：0 不是能连的端口，大于 65535 也不可能被当成端口。
 * host 可以是 IP 字面量，也可以是主机名（主机名会用系统解析器解析成 IP，
 * 因为 dns.Resolver.setServers 只收 IP）。IPv6 必须写成方括号形式
 * （[::1]:5353），免得跟冒号分隔的端口混淆。
 */
function assertServerAddress(item: string): void {
  const fail = (why: string): never => {
    throw new Error(`${DNS_SERVERS_ENV} 里的 ${JSON.stringify(item)} 不合法：${why}`);
  };
  const colon = item.lastIndexOf(":");
  if (colon <= 0) fail("缺少端口，格式应为 host:port");
  const host = item.slice(0, colon);
  const port = item.slice(colon + 1);
  if (!/^\d+$/.test(port)) fail("端口不是数字");
  const portNum = Number(port);
  if (portNum < 1 || portNum > 65535) fail("端口超出 1-65535");
  if (host.startsWith("[")) {
    if (!host.endsWith("]")) fail("IPv6 地址的方括号没闭合");
    const inner = host.slice(1, -1);
    if (!isIP(inner)) fail("方括号里不是合法的 IP 地址");
    return;
  }
  if (!/^[A-Za-z0-9._-]+$/.test(host)) {
    fail("主机名里有非法字符（IPv6 要写成 [addr]:port）");
  }
}

/** 拆出 host 与端口。 */
function splitServer(item: string): { host: string; port: number } {
  const colon = item.lastIndexOf(":");
  return { host: item.slice(0, colon), port: Number(item.slice(colon + 1)) };
}

/**
 * 从 origin 里取出主机名。
 *
 * undici 交过来的 origin 有时是完整来源（"http://host:port/"），有时是裸主机名
 * 加端口。两种都要认。
 */
function hostnameFromOrigin(origin: unknown): string {
  if (origin instanceof URL) return origin.hostname;
  const raw = String(origin ?? "").trim();
  if (!raw) return "";
  const withScheme = raw.includes("://") ? raw : `http://${raw}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.hostname) return parsed.hostname;
  } catch {
    /* 不是 URL，就按裸主机名处理 */
  }
  return raw.replace(/:\d+$/, "");
}

/**
 * 每个解析服务器列表一个 Resolver。
 *
 * 复用同一个 Resolver 是为了复用它的连接与内部状态；不同列表用不同的实例，
 * 免得 setServers 的改动互相覆盖。
 */
const resolverCache = new Map<string, ResolverSlot>();

interface ResolverSlot {
  resolver: dns.Resolver;
  /** 把主机名换成 IP 再交给 setServers（它只收 IP）。 */
  ready: Promise<void>;
}

function resolverFor(servers: string[]): ResolverSlot {
  const key = servers.join(",");
  const cached = resolverCache.get(key);
  if (cached) return cached;
  const resolver = new dns.Resolver();
  const slot: ResolverSlot = { resolver, ready: applyServers(resolver, servers) };
  resolverCache.set(key, slot);
  return slot;
}

/**
 * 把服务器列表交给 setServers。
 *
 * setServers 只收 IP 字面量（给域名会抛 ERR_INVALID_IP_ADDRESS），所以主机名
 * 要先用系统解析器换成 IP。全是 IP 时这一步不花时间。
 */
async function applyServers(resolver: dns.Resolver, servers: string[]): Promise<void> {
  const specs: string[] = [];
  for (const item of servers) {
    const { host, port } = splitServer(item);
    const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const address = isIP(bare) ? bare : await resolveHostToIp(bare);
    specs.push(address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`);
  }
  resolver.setServers(specs);
}

/** 用系统解析器把主机名变成一个 IP 地址。 */
function resolveHostToIp(host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err) {
        reject(new Error(`解析 DNS 服务器 ${host} 失败：${err.message}`));
        return;
      }
      if (!addresses || addresses.length === 0) {
        reject(new Error(`解析 DNS 服务器 ${host} 失败：没有地址`));
        return;
      }
      // 优先 IPv4：解析服务器基本都在 IPv4 上，而 ::1 与 127.0.0.1 常常并存，
      // 挑错会让桩收不到查询。
      const v4 = addresses.find((entry) => entry.family === 4);
      resolve((v4 ?? addresses[0]).address);
    });
  });
}

/**
 * 造一个用指定服务器的 lookup。
 *
 * 空列表 → undefined（调用方不该挂拦截器）。
 * 有列表 → 返回 lookup：并发问 v4 与 v6，谁先成功就交谁的地址；都失败就交
 * resolve4 的错误（它的消息比 v6 的更能说明是名字的问题）。
 */
export function lookupWithServers(servers: string[]): DnsLookup | undefined {
  if (servers.length === 0) return undefined;
  const slot = resolverFor(servers);
  return (origin, _opts, cb) => {
    let settled = false;
    const deliver = (err: Error | null, addresses?: unknown): void => {
      if (settled) return;
      settled = true;
      cb(err, addresses);
    };
    // 服务器还没准备好（主机名要先换成 IP）就等它：解析本身是异步的，等一下无妨。
    slot.ready
      .then(() => {
        const hostname = hostnameFromOrigin(origin);
        if (!hostname) {
          deliver(new Error(`无法从 ${String(origin)} 里取出主机名`));
          return;
        }
        // v4 与 v6 并发问：谁先答上来就用谁，两个都失败才报错。
        let pending = 2;
        let err4: Error | null = null;
        const onSettled = (): void => {
          pending -= 1;
          if (pending === 0) {
            // 都失败：交 resolve4 的错误，它说的是「这个名字查不到」。
            deliver(err4 ?? new Error(`解析 ${hostname} 失败`));
          }
        };
        slot.resolver.resolve4(hostname, (e4, addrs4) => {
          if (!e4 && addrs4 && addrs4.length > 0) {
            deliver(null, addrs4.map((address) => ({ address, family: 4 })));
            return;
          }
          err4 = e4;
          onSettled();
        });
        slot.resolver.resolve6(hostname, (e6, addrs6) => {
          if (!e6 && addrs6 && addrs6.length > 0) {
            deliver(null, addrs6.map((address) => ({ address, family: 6 })));
            return;
          }
          onSettled();
        });
      })
      .catch((e: unknown) => {
        deliver(e instanceof Error ? e : new Error(String(e)));
      });
  };
}

/**
 * 给 dispatcher 用的 dns 拦截器。
 *
 * 没有服务器 → undefined，调用方保持原样的 dispatcher。
 */
export function dnsInterceptorFor(servers: string[]): DnsInterceptor | undefined {
  const lookup = lookupWithServers(servers);
  if (!lookup) return undefined;
  // SAFETY: undici 的 dns 拦截器要的 lookup 形状是 (origin, options, callback)，
  // 回调交地址数组 —— 这是它的文档约定，TypeScript 的类型里写不出来。
  const options = { lookup } as unknown as Parameters<typeof interceptors.dns>[0];
  return interceptors.dns(options);
}
