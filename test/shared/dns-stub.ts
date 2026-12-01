// test/shared/dns-stub.ts — 一个只在本机答话的 DNS 桩。
//
// 用途：沙箱里没有可用的系统 DNS 时，让指向它的解析请求得到一个确定的答案，
// 而不是碰运气看系统解析器怎么反应。
//
// 默认回答：任何查询都回 RCODE=3（NXDOMAIN），问题段原样贴回。
// 给了 answers 时：被点名的名字回一条 A 记录（指向 127.0.0.1），其余照旧回 NXDOMAIN。
// 这一条让测试能断言「解析出来的地址真的被用了」——只测失败路径的话，
// 一个什么都不做的桩也能让测试变绿。

import dgram from "node:dgram";

export interface DnsStub {
  /** 形如 ["127.0.0.1:5353"]：交给 FACADE_DNS_SERVERS 或 dns.Resolver.setServers。 */
  servers: string[];
  /** 收到过多少个查询。 */
  queries(): number;
  /** 关掉桩。 */
  close(): Promise<void>;
}

/**
 * 起一个 DNS 桩。
 *
 * 端口取内核给的随机号：固定的 5353 在并行跑测试时会撞车。
 * answers 的键是名字（如 "facade-test.internal"），值是 IPv4 地址。
 */
export async function startDnsStub(answers: Record<string, string> = {}): Promise<DnsStub> {
  const socket = dgram.createSocket("udp4");
  let count = 0;
  socket.on("message", (msg, rinfo) => {
    count += 1;
    const name = questionName(msg);
    const address = name ? answers[name] : undefined;
    if (!address) {
      // 头部：沿用查询的 id，flags 0x8183 = 标准查询 + 递归可用 + RCODE 3，
      // Qdcount 1，其余计数 0；问题段原样贴回。
      const header = Buffer.alloc(12);
      msg.copy(header, 0, 0, 2);
      header.writeUInt16BE(0x8183, 2);
      header.writeUInt16BE(1, 4);
      const response = Buffer.concat([header, msg.subarray(12)]);
      socket.send(response, rinfo.port, rinfo.address);
      return;
    }
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2); // 标准查询 + 递归可用 + RCODE 0
    header.writeUInt16BE(1, 4); // Qdcount
    header.writeUInt16BE(1, 6); // Ancount
    const answer = Buffer.alloc(16);
    answer.writeUInt16BE(0xc00c, 0); // 名字指针指回问题段
    answer.writeUInt16BE(1, 2); // TYPE A
    answer.writeUInt16BE(1, 4); // CLASS IN
    answer.writeUInt32BE(60, 6); // TTL
    answer.writeUInt16BE(4, 10); // RDLENGTH
    Buffer.from(address.split(".").map((part) => Number(part))).copy(answer, 12);
    const response = Buffer.concat([header, msg.subarray(12), answer]);
    socket.send(response, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
  const address = socket.address();
  return {
    servers: [`127.0.0.1:${address.port}`],
    queries: () => count,
    close: () =>
      new Promise<void>((resolve) => {
        socket.close(() => resolve());
      }),
  };
}

/** 从查询里取出问题段的名字（小写）。 */
function questionName(msg: Buffer): string | null {
  if (msg.length < 13) return null;
  const labels: string[] = [];
  let offset = 12;
  while (offset < msg.length) {
    const len = msg.readUInt8(offset);
    if (len === 0) break;
    if (len > 63) return null;
    labels.push(msg.toString("utf8", offset + 1, offset + 1 + len));
    offset += 1 + len;
  }
  return labels.join(".").toLowerCase();
}
