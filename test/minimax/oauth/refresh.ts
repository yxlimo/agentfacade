// test/minimax/oauth/refresh.ts — MiniMax 这条登录态：换令牌与取凭据。
//
//   node --experimental-strip-types test/minimax/oauth/refresh.ts
// refresh token 是轮换的：换一次就作废，而平台在看到同一份 token 被用了两次
// 时，会把**整个会话**的令牌一起撤掉。所以同一份会话同一时刻只能有一个
// 刷新者。
//
// 网关里那个刷新者是定时器：它每分钟问一次，快到期就换。请求那一条路不换
// 令牌——它看到过期的就报错。这条测试守住这一点：
//
//   1. 请求路径（取凭据、发请求）从不向平台要令牌。
//   2. 定时器只在临期时才换。
//   3. 平台拒了刷新之后，别再拿这份会话去问平台（记成死的，直接回答 503）。
//
// 平台那边是假的：本地起一个 HTTP 服务冒充 OAuth 服务。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../../shared/harness.ts";

/** 刷新/取凭据失败时抛出来的错误：状态与提示都在上面。 */
interface RefreshError extends Error {
  /** 给客户端看的状态码。 */
  status?: number;
  /** 客户端看到的那句提示。 */
  hint?: string;
}

/** 抓住一个错误：不是 Error 的也包成 Error，属性照样读得出来。 */
function caughtOf(error: unknown): RefreshError {
  return error instanceof Error ? error : new Error(String(error));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-oauth-refresh-"));
process.env.FACADE_DATA_DIR = tmp;

/* ------------------------------------------------------------------ *
 * 假 OAuth 服务
 * ------------------------------------------------------------------ */

let tokenCalls = 0;
/** 平台答什么：true = 拒绝（invalid_grant），false = 正常发新的 token。 */
let refuse = true;

const fake = http.createServer((req, res) => {
  const chunks: string[] = [];
  req.on("data", (c) => chunks.push(String(c)));
  req.on("end", () => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/oauth2/token")) {
      tokenCalls++;
      if (refuse) {
        return send(400, {
          error: "invalid_grant",
          error_description: "this refresh token can no longer be used, start a new authorization",
        });
      }
      return send(200, {
        access_token: "mmoat_new_access",
        refresh_token: "mmort_new_refresh",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "agent.default",
      });
    }
    send(404, { error: "not_found" });
  });
});

await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const port = (fake.address() as { port: number }).port;
process.env.MINIMAX_OAUTH_ORIGIN = `http://127.0.0.1:${port}`;

const { writeSession } = await import("../../../lib/account/session.ts");
const { clearDeadSession } = await import("../../../lib/account/dead-sessions.ts");
const { providerSecretId } = await import("../../../lib/platform/providers.ts");
const { ensureCredential, refreshSession } = await import("../../../lib/minimax/oauth.ts");

const providerId = "minimax";
const id = providerSecretId(providerId);

/** 一份会话：临期（还有一分钟到期），所以定时器会换它。 */
function session(generation: number, access: string, refresh: string, minutesLeft: number) {
  return {
    schemaVersion: 1,
    clientId: "mcode-public",
    audience: "agent-backend",
    scopes: ["agent.default"],
    region: "cn",
    accessToken: access,
    refreshToken: refresh,
    tokenType: "Bearer",
    expiresAtMs: Date.now() + minutesLeft * 60_000,
    generation,
    loginAtMs: Date.now(),
    refreshedAtMs: Date.now(),
  };
}

/** 两段用例共用这一个变量：抓到的是哪个错误，看 status 就够。 */
let thrown: RefreshError | null = null;

/* ------------------------------------------------------------------ *
 * 平台拒了刷新之后，别再拿这份会话去问平台
 * ------------------------------------------------------------------ */

writeSession(id, session(1, "mmoat_old", "mmort_old", 1));

console.log("平台拒绝了刷新");

try {
  await refreshSession(providerId);
} catch (e) {
  thrown = caughtOf(e);
}
check("抛错了", thrown !== null, "没抛");
check("状态是 503", thrown?.status === 503, String(thrown?.status));
check(
  "提示说清是哪儿抢走了这份会话",
  String(thrown?.hint ?? "").includes("只能有一个持有者"),
  String(thrown?.hint),
);
check(
  "提示提到平台会撤掉同一个账号的其它会话",
  String(thrown?.hint ?? "").includes("同一个账号"),
  String(thrown?.hint),
);
check("平台被问了一次", tokenCalls === 1, String(tokenCalls));

console.log("");
console.log("别再问平台了");

thrown = null;
try {
  await refreshSession(providerId);
} catch (e) {
  thrown = caughtOf(e);
}
check("还是抛错", thrown !== null, "没抛");
check("状态还是 503", thrown?.status === 503, String(thrown?.status));
check("平台没有被再问", tokenCalls === 1, String(tokenCalls));

thrown = null;
try {
  await ensureCredential(providerId);
} catch (e) {
  thrown = caughtOf(e);
}
check("取凭据时也不问平台", thrown !== null && thrown?.status === 503, String(thrown?.status));
check("平台还是没有被问", tokenCalls === 1, String(tokenCalls));

console.log("");
console.log("没到临期就不换");

refuse = false;
writeSession(id, session(2, "mmoat_fresh", "mmort_fresh", 60));
const unchanged = await refreshSession(providerId);
check("原样返回，没有去换", unchanged.refreshToken === "mmort_fresh", String(unchanged.refreshToken));
check("平台没有被问", tokenCalls === 1, String(tokenCalls));

console.log("");
console.log("写进新会话之后可以再试");

writeSession(id, session(2, "mmoat_new", "mmort_new", 1));
const session2 = await refreshSession(providerId);
check("刷新成功了", session2.generation === 3, String(session2.generation));
check("平台被问了一次", tokenCalls === 2, String(tokenCalls));
check("拿到的是新的 refresh token", session2.refreshToken === "mmort_new_refresh", String(session2.refreshToken));

console.log("");
console.log("操作者清了那个记号，可以再试一次");

refuse = true;
// 刚换来的令牌还有一个小时才到期，所以再写一份临期的：定时器会换它。
writeSession(id, session(3, "mmoat_again", "mmort_again", 1));
await refreshSession(providerId).catch(() => {});
check("平台拒了", tokenCalls === 3, String(tokenCalls));
clearDeadSession(id);
let retried: RefreshError | null = null;
try {
  await refreshSession(providerId);
} catch (e) {
  retried = caughtOf(e);
}
check("平台又被问了一次", tokenCalls === 4, String(tokenCalls));
check("还是那个拒绝", retried?.status === 503, String(retried?.status));

/* ------------------------------------------------------------------ *
 * 请求路径不换令牌
 * ------------------------------------------------------------------ */

// 平台从现在起正常答：下面这段问的都是「换不换」，不是「换不换得成」。
refuse = false;
// 上面那段最后把这份会话记成死的；写一份新会话会把那个记号抹掉。
writeSession(id, session(1, "mmoat_old", "mmort_old", -5));

console.log("");
console.log("请求路径不换令牌");

// 令牌已经过期了：请求路径要报过期，而不是自己去换。
const callsBefore = tokenCalls;
thrown = null;
try {
  await ensureCredential(providerId);
} catch (e) {
  thrown = caughtOf(e);
}
check("过期会报错", thrown !== null, "没抛");
check("状态是 503", thrown?.status === 503, String(thrown?.status));
check("平台没有被问", tokenCalls === callsBefore, String(tokenCalls));

console.log("");
console.log("临期才换");

// 还有 59 分钟：不到临期，不换。
writeSession(id, session(1, "mmoat_fresh", "mmort_fresh", 59));
const notDue = await refreshSession(providerId);
check("没到临期就原样返回", notDue.refreshToken === "mmort_fresh", String(notDue.refreshToken));
check("平台没有被问", tokenCalls === callsBefore, String(tokenCalls));

// 还有一分钟：临期了，换。
writeSession(id, session(1, "mmoat_due", "mmort_due", 1));
const refreshed = await refreshSession(providerId);
check("临期就换了", refreshed.refreshToken === "mmort_new_refresh", String(refreshed.refreshToken));
check("平台被问了一次", tokenCalls === callsBefore + 1, String(tokenCalls));

fake.close();

finish();
