// test/admin/accounts/manage.ts — 删账号要把它的登录会话一起清掉，
// 而且要删干净（lib/admin/accounts/manage.ts 的 deleteAccount）。
//
//   node --experimental-strip-types test/admin/accounts/manage.ts
//
// 离线：只写临时库，不发真请求，只往 cache 表里写编造的登录会话。
//
// 现场一：账号 id 会复用（全删光后下一个又从 1 开始）。删账号时若留下一条
// pending 会话，下一个顶着同一 id 的新账号就显示「正在登录」，面板
// 该说的是「没有可用凭据」。这里把那条链钉住。
//
// 现场二：注销账号 = 彻底删除：账号行、它名下的凭据、旧位置的那些记录都跟着走，
// 只有请求日志与用量统计留着痕迹。这里查的就是「删干净」这件事：
//   1. 删掉一个账号：账号行没了，它自己的凭据没了，没留下别的记录
//   2. 别的账号的凭据不动（不连坐）
//   3. 冷却那行也跟着删：冷却按账号 id 认人，账号没了这一行就是孤儿
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../../shared/harness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "admin-login-cleanup-"));
// 测试只能用临时目录：默认回落会撞到生产数据目录。
process.env.FACADE_DATA_DIR = DATA_DIR;

/* ------------------------------------------------------------------ *
 * 登录会话：形状与 login.ts 的 saveLogin 写进 cache 的那一行一样。
 * 半凭据是编造的，不指向任何真东西。
 * ------------------------------------------------------------------ */

const { setCached, listCached, peekCached, closeStore, setSecret, getSecret, listSecrets } = await import(
  "../../../lib/store/index.ts"
);
const { addAccount, provider } = await import("../../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../../shared/simulated-platform.ts");
// 删账号走 admin 层那条（providers 层只删行，不清会话）。
const { deleteAccount } = await import("../../../lib/admin/accounts/manage.ts");
const { loginActivity } = await import("../../../lib/admin/login.ts");
const { upstreamState } = await import("../../../lib/admin/upstreams.ts");
const { UpstreamState } = await import("../../../lib/gen/agentfacade/admin/v1/admin_pb.ts");
// 冷却按账号 id 认人：账号删了，这一行就是孤儿
const { listCooldowns, setCooldown } = await import("../../../lib/route/cooldown.ts");
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../../shared/vendor-platform.ts");

interface FakeLogin {
  loginId: string;
  upstreamId: string;
  accountId: string;
  status: string;
  method: string;
  authorizationUrl: string;
  userCode: string;
  expiresAt: number;
  message: string;
  username: string;
  poll: Record<string, unknown> | null;
  credentialId: string;
}

/** 按 login.ts 的键与形状写一条 pending 会话。 */
function writePendingLogin(accountId: string, loginId: string): void {
  const session: FakeLogin = {
    loginId,
    upstreamId: "minimax",
    accountId,
    status: "pending",
    method: "device",
    authorizationUrl: "https://example.invalid/authorize", // 编造的样例
    userCode: "TEST-CODE",
    expiresAt: Date.now() + 10 * 60 * 1000,
    message: "等你点授权",
    username: "",
    poll: { kind: "minimax", auth: {} },
    credentialId: "",
  };
  // login.ts 的 saveLogin 就是 setCached(`login:${loginId}`, session)。
  setCached(`login:${loginId}`, session);
}

/** 这个账号名下还剩几条 login: 缓存行。 */
function loginRowsOf(accountId: string): string[] {
  const ids: string[] = [];
  for (const row of listCached("login:")) {
    const session = peekCached<FakeLogin>(row.id)?.data;
    if (session?.accountId === accountId) ids.push(row.id);
  }
  return ids;
}

console.log("");
console.log("删账号清掉登录会话");

// 一、建两个账号，各起一条 pending 会话。
// No platform rows are seeded at startup: create the row the test's accounts hang off.
ensureSimulatedPlatform("minimax");
const first = addAccount({ platform: "minimax", alias: "第一个" });
const firstId = String(first.id ?? "");
check("建出了账号", Boolean(firstId) && first.ok === true, JSON.stringify(first));
writePendingLogin(firstId, "login-for-first-account");
check("会话写进了 cache 表", loginRowsOf(firstId).length === 1, JSON.stringify(loginRowsOf(firstId)));
check("这个账号正在登录", loginActivity(firstId).loggingIn === true, JSON.stringify(loginActivity(firstId)));
check(
  "平台状态是正在登录",
  upstreamState(firstId) === UpstreamState.LOGGING_IN,
  String(upstreamState(firstId)),
);

const other = addAccount({ platform: "minimax", alias: "另一个" });
const otherId = String(other.id ?? "");
writePendingLogin(otherId, "login-for-other-account");
check("另一个账号也在登录", loginActivity(otherId).loggingIn === true, JSON.stringify(loginActivity(otherId)));

// 二、删第一个账号：它的会话清掉，另一个账号的会话不误伤。
const removed = deleteAccount(firstId);
check("删掉了账号", removed.ok === true, JSON.stringify(removed));
check("新状态下这个账号名下没有 login 缓存行", loginRowsOf(firstId).length === 0, JSON.stringify(loginRowsOf(firstId)));
check("另一个账号的会话还在（清理按 accountId 认人）", loginRowsOf(otherId).length === 1, JSON.stringify(loginRowsOf(otherId)));
check("另一个账号还在登录", loginActivity(otherId).loggingIn === true, JSON.stringify(loginActivity(otherId)));

// 三、把账号全删光 → 再建一个新账号（复用第一个的 id）→ 不再「正在登录」。
// nextAccountId 取现存最大号加一：留着别的账号，新账号就不会复用 1。
deleteAccount(otherId);
const second = addAccount({ platform: "minimax", alias: "第二个" });
const secondId = String(second.id ?? "");
check("新账号复用了第一个账号的 id", secondId === firstId, `${firstId} -> ${secondId}`);
check("新账号名下没有 login 缓存行", loginRowsOf(secondId).length === 0, JSON.stringify(loginRowsOf(secondId)));
check("新账号不在登录", loginActivity(secondId).loggingIn === false, JSON.stringify(loginActivity(secondId)));
check(
  "新账号状态是没有可用凭据，不是正在登录",
  upstreamState(secondId) === UpstreamState.NO_CREDENTIAL,
  String(upstreamState(secondId)),
);

console.log("");
console.log("删账号只删它自己那一份");

ensureSimulatedPlatform("qoder");
insertVendorPlatform("tokenrhythm");

{
  const one = addAccount({ platform: "tokenrhythm", alias: "租户 1" });
  const two = addAccount({ platform: "tokenrhythm", alias: "租户 2" });
  check("两个账号建出来了", Boolean(one.id && two.id) && one.id !== two.id, `${one.id} ${two.id}`);
  setSecret(`key:provider:${one.id}:account`, "account", { account: "acct-one", password: "pw", apiKey: "sk_tr_one" });
  setSecret(`key:provider:${two.id}:account`, "account", { account: "acct-two", password: "pw", apiKey: "sk_tr_two" });

  const result = deleteAccount(two.id!);
  check("删掉了", result.ok, result.message);
  check("账号行没了", provider(two.id!) === null);
  check("它自己的凭据没了", getSecret(`key:provider:${two.id}:account`) === null);
  check(
    "另一个账号的凭据还在，没被连坐",
    (getSecret<any>(`key:provider:${one.id}:account`)?.account ?? "") === "acct-one",
    JSON.stringify(getSecret(`key:provider:${one.id}:account`)),
  );
  check(
    "删号没有留下别的记录",
    listSecrets(`key:provider:${two.id}`).length === 0 && getSecret(`session:provider:${two.id}`) === null,
    JSON.stringify(listSecrets(`key:provider:${two.id}`).map((s) => s.id)),
  );
  deleteAccount(one.id!);
}

console.log("");
console.log("删账号要把冷却也删掉");

{
  // 冷却按账号 id 认人。账号删了这一行就是孤儿 —— 指着一个不存在的账号的额度，
  // 以后的统计与面板都要按 id 扫到它。
  const made = addAccount({ platform: "qoder", alias: "冷却过的账号" });
  const id = made.id!;
  setCooldown(id, Date.now() + 10 * 60_000, "quota");
  check(
    "冷却写进去了",
    listCooldowns().some((row) => row.providerId === id),
    JSON.stringify(listCooldowns().map((row) => row.providerId)),
  );

  const result = deleteAccount(id);
  check("账号删掉了", result.ok, result.message);
  check(
    "冷却也没了",
    !listCooldowns().some((row) => row.providerId === id),
    JSON.stringify(listCooldowns().map((row) => row.providerId)),
  );
}
closeStore();
fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
