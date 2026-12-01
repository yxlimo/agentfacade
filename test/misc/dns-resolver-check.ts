// test/misc/dns-resolver-check.ts — 可选的定制 DNS（FACADE_DNS_SERVERS）。
//
//   node --experimental-strip-types test/misc/dns-resolver-check.ts
//
// 这条测试要钉住两件事：
//   1. 解析服务器列表的读法与校验（不合法就抛错，别静默）。
//   2. 挂着拦截器时，连接真的走那些解析服务器；不设环境变量时，dispatcher 与
//      之前完全一样。
//
// 离线：DNS 桩在本机 UDP 上自己答话；HTTP 端是本机的 mock。不打任何真上游。

import "../shared/data-dir-setup.ts";
import http from "node:http";
import { Agent, fetch as undiciFetch } from "undici";
import { check, finish } from "../shared/harness.ts";
import { startDnsStub } from "../shared/dns-stub.ts";
import { dnsInterceptorFor, dnsServersFromEnv } from "../../lib/core/dns-resolver.ts";
import { installFetchDispatcher } from "../../lib/core/fetch-dispatcher.ts";

const ENV = "FACADE_DNS_SERVERS";

function withEnv(value: string | null): void {
  if (value === null) delete process.env[ENV];
  else process.env[ENV] = value;
}

/** 装一个带 dns 拦截器的 dispatcher，返回它。 */
function agentWith(servers: string[]): Agent {
  const interceptor = dnsInterceptorFor(servers);
  const agent = new Agent();
  return interceptor ? (agent.compose([interceptor]) as Agent) : agent;
}

/** fetch 失败时把错误码与消息挖出来。 */
function describe(err: unknown): { code: string; message: string } {
  const e = err as { cause?: { code?: string; message?: string }; code?: string; message?: string };
  return {
    code: String(e?.cause?.code ?? e?.code ?? ""),
    message: String(e?.cause?.message ?? e?.message ?? ""),
  };
}

try {
  console.log("");
  console.log("环境变量：没设就没有解析服务器，不挂拦截器");
  {
    withEnv(null);
    check("没设时是空列表", dnsServersFromEnv().length === 0, JSON.stringify(dnsServersFromEnv()));
    check("没设时没有拦截器", dnsInterceptorFor([]) === undefined);
    withEnv("");
    check("空串也是空列表", dnsServersFromEnv().length === 0, JSON.stringify(dnsServersFromEnv()));
  }

  console.log("");
  console.log("环境变量：一串 host:port");
  {
    withEnv("127.0.0.1:5353");
    const servers = dnsServersFromEnv();
    check("解析出一个服务器", servers.length === 1, JSON.stringify(servers));
    check("值就是原样", servers[0] === "127.0.0.1:5353", JSON.stringify(servers));
    withEnv("127.0.0.1:5353, 127.0.0.2:5354 ,");
    const many = dnsServersFromEnv();
    check("逗号切分并去空白", many.length === 2, JSON.stringify(many));
    check("第二项也干净", many[1] === "127.0.0.2:5354", JSON.stringify(many));
  }

  console.log("");
  console.log("环境变量：不合法就抛错（不静默忽略）");
  {
    for (const bad of ["127.0.0.1", "127.0.0.1:70000", "a:b:c", "127.0.0.1:0", "127.0.0.1:abc"]) {
      withEnv(bad);
      let threw: unknown = null;
      try {
        dnsServersFromEnv();
      } catch (e) {
        threw = e;
      }
      const message = threw instanceof Error ? threw.message : "";
      check(`${bad} 被拒`, threw instanceof Error, String(threw));
      check(`${bad} 的错误里带上了原文`, message.includes(bad), message);
    }
  }

  console.log("");
  console.log("解析：查询真的走到指定的服务器");
  {
    // 桩答 A 记录：facade-test.internal → 127.0.0.1
    const stub = await startDnsStub({ "facade-test.internal": "127.0.0.1" });
    try {
      // 一个本机的 HTTP 端：解析对了才连得上它。
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        const dispatcher = agentWith(stub.servers);
        let status = 0;
        let body = "";
        let failure: string | null = null;
        try {
          const res = await undiciFetch(`http://facade-test.internal:${port}/`, {
            dispatcher: dispatcher as never,
          });
          status = res.status;
          body = await res.text();
        } catch (e) {
          failure = JSON.stringify(describe(e));
        }
        check("解析到的地址被真的用上了（拿到 200）", status === 200, failure ?? String(status));
        check("响应体正确", body === "ok", JSON.stringify(body));
        check("桩收到了查询", stub.queries() > 0, String(stub.queries()));
      } finally {
        server.close();
      }
    } finally {
      await stub.close();
    }
  }

  console.log("");
  console.log("解析：服务器地址写主机名也行（setServers 只收 IP，代码会先换好）");
  {
    const stub = await startDnsStub({ "facade-test.internal": "127.0.0.1" });
    try {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        // 把桩的地址写成主机名 localhost 而不是 127.0.0.1。
        const hostPort = stub.servers[0].split(":")[1];
        const dispatcher = agentWith([`localhost:${hostPort}`]);
        let status = 0;
        let failure: string | null = null;
        try {
          const res = await undiciFetch(`http://facade-test.internal:${port}/`, {
            dispatcher: dispatcher as never,
          });
          status = res.status;
          await res.text();
        } catch (e) {
          failure = JSON.stringify(describe(e));
        }
        check("主机名形式的服务器地址也能用（拿到 200）", status === 200, failure ?? String(status));
        check("桩收到了查询", stub.queries() > 0, String(stub.queries()));
      } finally {
        server.close();
      }
    } finally {
      await stub.close();
    }
  }

  console.log("");
  {
    const stub = await startDnsStub();
    try {
      const dispatcher = agentWith(stub.servers);
      let failed = false;
      let detail = { code: "", message: "" };
      try {
        const res = await undiciFetch("http://nonexistent.invalid/", { dispatcher: dispatcher as never });
        await res.text();
      } catch (e) {
        failed = true;
        detail = describe(e);
      }
      check("fetch 失败了", failed, JSON.stringify(detail));
      const fromResolver = ["ENOTFOUND", "EAI_AGAIN"].includes(detail.code);
      check("错误来自解析层", fromResolver, JSON.stringify(detail));
      check("桩收到了查询", stub.queries() > 0, String(stub.queries()));
    } finally {
      await stub.close();
    }
  }

  console.log("");
  console.log("全局 dispatcher：装了拦截器之后上游连接真的走定制 DNS");
  {
    const stub = await startDnsStub({ "facade-test.internal": "127.0.0.1" });
    try {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        withEnv(stub.servers.join(","));
        installFetchDispatcher();
        let status = 0;
        let failure: string | null = null;
        try {
          const res = await fetch(`http://facade-test.internal:${port}/`);
          status = res.status;
          await res.text();
        } catch (e) {
          failure = JSON.stringify(describe(e));
        }
        check("走定制 DNS 连上了（拿到 200）", status === 200, failure ?? String(status));
        check("桩收到了查询", stub.queries() > 0, String(stub.queries()));
      } finally {
        server.close();
      }
    } finally {
      await stub.close();
    }
  }

  console.log("");
  console.log("不设环境变量：dispatcher 与之前一样");
{
    withEnv(null);
    check("没有拦截器", dnsInterceptorFor(dnsServersFromEnv()) === undefined);
    // 「没设时行为与之前一致」的可观察判据：系统解析器能答的名字（localhost）
    // 在不设环境变量时仍然连得上 —— 定制 DNS 没有接管它。
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      installFetchDispatcher();
      let status = 0;
      let failure: string | null = null;
      try {
        const res = await fetch(`http://localhost:${port}/`);
        status = res.status;
        await res.text();
      } catch (e) {
        failure = JSON.stringify(describe(e));
      }
      check("不设时系统解析器照常工作（localhost 连得上）", status === 200, failure ?? String(status));
    } finally {
      server.close();
    }
    // 不带拦截器的 fetch 一样要失败（沙箱里没有能答话的 DNS），但失败方式可能
    // 不同：系统解析器给的是它自己的错误码。所以这里只断言「也失败」。
    let failed = false;
    let detail = { code: "", message: "" };
    try {
      const res = await undiciFetch("http://nonexistent.invalid/", {
        dispatcher: agentWith([]) as never,
      });
      await res.text();
    } catch (e) {
      failed = true;
      detail = describe(e);
    }
    check("不设时同样连不上（系统解析器也答不了这个名字）", failed, JSON.stringify(detail));
  }
} finally {
  withEnv(null);
}
finish();
