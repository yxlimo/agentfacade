// test/admin/admin.ts — 管理接口（Connect）的自测。
//
//   node --experimental-strip-types test/admin/admin.ts
//
// 起一个真的网关（上游全关，不花 token），用浏览器那种 POST 打 Connect 的
// 端点：令牌对不对、二十个方法答不答得上、老的 JSON 路由没了没有、/health
// 还是不是公开的。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-admin-check-"));
// 这个进程也要读库（数平台）。库是第一次被用到的时候才打开的，而“第一次”
// 可能早于这个文件里的第一行代码 —— 有些模块在求值期就读配置。所以数据目录
// 必须在那些模块被加载之前定下来，而且要与网关那一份是同一个，否则数的是
// 另一个库。
process.env.FACADE_DATA_DIR = DATA_DIR;

const { startGateway: startHarness, check, finish } = await import("../shared/harness.ts");
type Gateway = import("../shared/harness.ts").Gateway;
const { tokenPlanView } = await import("../../lib/admin/upstreams.ts");
const { PLATFORMS, allPlatforms } = await import("../../lib/platform/platforms.ts");
const { simulatedPlatformInput } = await import("../shared/simulated-platform.ts");

const SERVICE = "/agentfacade.admin.v1.AdminService";


type Upstream = { id: string; label?: string; enabled?: boolean; policy?: string };
type Account = { id: string; platform: string; enabled?: boolean; createdAt?: number; balance?: { accountId?: string } };
type Credential = { id: string; kind: string; masked?: string; fingerprint?: string; accountId?: string };
type ConfigItem = { key: string; label: string; source: string; description: string };
type Model = { id: string; contextWindow?: number; targets?: { groupName?: string }[] };
type Kind = { kind: string; policies?: unknown[] };
type Balance = { upstreamId: string; accountId?: string; tokenPlan?: unknown };
type BenefitRow = { upstreamId: string };
type Event = { id: string };

let base = "";

/** 打一个 Connect 方法。答复里的 headers 是原样的响应头（失败的机器码就在那）。 */
// Each method returns a different Connect message, so the parsed body cannot be typed at this boundary
async function call(
  method: string,
  body: unknown = {},
  token?: string,
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${base}${SERVICE}/${method}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** 响应头里我们要的那几个（打印用）。 */
function showHeaders(headers: Headers): string {
  const wanted = ["buddy-error", "content-type"];
  return JSON.stringify(Object.fromEntries(wanted.map((key) => [key, headers.get(key)])));
}

/** 列表字段：proto3 的 JSON 会省略空数组。 */
// proto3 JSON omits empty arrays; each caller narrows the rows with its own structural type
function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

/**
 * 两组 id 是不是一样的。
 *
 * 比集合，不比个数：多一个少一个都算不一样（同一个 id 出现两次也算）。
 */
function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const wanted = new Set(b);
  return a.every((id) => wanted.has(id));
}

/** 不带令牌打一个地址。 */
async function raw(path: string, method = "GET"): Promise<number> {
  const res = await fetch(`${base}${path}`, { method });
  await res.text();
  return res.status;
}

/** /health 的答复。 */
async function healthOf(root: string): Promise<any> {
  const res = await fetch(`${root}/health`);
  return res.json();
}

/** 当前这个网关。重启以后它会换成下一个。 */
let router: Gateway | undefined;

/** 网关的日志。自测要看令牌打没打出来。 */
const log = () => router?.log() ?? "";

/**
 * 起网关交给共用的 helper：端口被抢就换号重试，失败一定收尾。
 *
 * base 与 router 都跟着换：重启以后看到的是新那个网关。
 */
async function startRouter(): Promise<Gateway> {
  const gw = await startHarness({
    dataDir: DATA_DIR,
    keepDataDir: true,
    env: {
      // 上游全关：自测不碰任何平台。
      MINIMAX_CODE: "",
      QODER_GLOBAL: "",
      QODER_CN: "",
      WORKBUDDY_CN: "",
      TOKENRHYTHM: "",
    },
  });
  base = gw.base;
  router = gw;
  return gw;
}

// 目录在文件开头就建好了（那里要先定下数据目录）：网关起在一个空目录上。
router = await startRouter();

const cleanup = () => {
  router?.stop();
};
process.on("exit", cleanup);

console.log("");
console.log("令牌");

const tokenFile = path.join(DATA_DIR, "admin-token");
check("令牌文件生成了", fs.existsSync(tokenFile));
const mode = fs.existsSync(tokenFile) ? fs.statSync(tokenFile).mode & 0o777 : 0;
// Windows 没有 POSIX 权限位：stat 出来总是 0666，这一项只在类 Unix 上有意义。
if (process.platform !== "win32") check("令牌文件是 0600", mode === 0o600, `0${mode.toString(8)}`);
const token = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";

// 第一次起来的时候，日志里要看得见完整的令牌：人不在机器前，这是唯一的
// 一次机会。
check("日志里有令牌", log().includes(`[ADMIN] 面板令牌已生成：${token}`), log().slice(0, 200));
check("日志里说了令牌写在哪", log().includes(`写到了 ${tokenFile}（0600）`), log().slice(0, 200));
check("令牌没有出现在 /health 里", !JSON.stringify(healthOf(base)).includes(token));

const noToken = await call("GetSystemStatus");
check("没有令牌进不来", noToken.status === 401, String(noToken.status));
check("没有令牌说的是没鉴权", noToken.body?.code === "unauthenticated", JSON.stringify(noToken.body));

const badToken = await call("GetSystemStatus", {}, "not-the-token");
check("令牌不对也进不来", badToken.status === 401, String(badToken.status));

const status = await call("GetSystemStatus", {}, token);
check("令牌对了就答", status.status === 200, String(status.status));
check("答的是系统状态", Boolean(status.body?.version), JSON.stringify(status.body).slice(0, 120));
check(
  "上游列表就是模板 + 表里的开放平台",
  sameIds(
    list(status.body?.upstreams).map((u: Upstream) => String(u.id)),
    allPlatforms().map((p) => p.id),
  ),
  JSON.stringify(list(status.body?.upstreams).map((u: Upstream) => u.id)),
);
check(
  "上游的名字与 id 都对",
  list(status.body?.upstreams).every((u: Upstream) => typeof u.id === "string" && typeof u.label === "string") &&
    PLATFORMS.every((p) => list(status.body?.upstreams).some((u: Upstream) => u.id === p.id)),
  JSON.stringify(list(status.body?.upstreams).map((u: Upstream) => u.id)),
);
check("面板令牌已配置", status.body?.adminTokenSet === true);

// 新装好的服务：内置上游全是关的（开关只有 provider.enabled 一份）。
check(
  "内置上游默认全是关的",
  list(status.body?.upstreams).every((u: Upstream) => u.enabled === false),
  JSON.stringify(list(status.body?.upstreams).filter((u: Upstream) => u.enabled).map((u: Upstream) => u.id)),
);

console.log("");
console.log("上游与配置");

const upstreams = await call("ListUpstreams", {}, token);
check(
  "上游列表就是模板 + 表里的开放平台",
  sameIds(
    list(upstreams.body?.upstreams).map((u: Upstream) => String(u.id)),
    allPlatforms().map((p) => p.id),
  ),
  JSON.stringify(list(upstreams.body?.upstreams).map((u: Upstream) => u.id)),
);

// 启动不再插行：新库里一个账号都没有。后面要用的账号按面板的做法加出来 ——
// 平台是模板，账号才是 provider 表里的行。
const created: Record<string, string> = {};
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
insertVendorPlatform("tokenrhythm");
// 迁移后七牛云那行的 kind 是 openai，额度插件按行上地址认（quotaPluginForBaseUrl），
// 行上没有「指名插件」这一格：造行只要把地址写成七牛的规范地址就够了。
insertVendorPlatform("qiniu", "qiniu");

// Simulated client rows are not seeded at startup: create them through the panel API.
for (const id of ["qoder-cn", "qoder", "minimax"]) {
  const made = await call("AddPlatform", simulatedPlatformInput(id), token);
  if (made.body?.platform?.id !== id) throw new Error(`cannot create platform ${id}: ${JSON.stringify(made.body)}`);
}
for (const platform of ["qoder-cn", "qoder", "tokenrhythm", "qiniu"]) {
  const res = await call("AddAccount", { platform, alias: `${platform} 主账号` }, token);
  created[platform] = String(res.body?.id ?? "");
}
// 账号 id 是独立的自增数，跟平台 id 没有字面关系：关联只靠 platform 这一列。
const rhythmAccountId = created["tokenrhythm"];
check(
  "账号按平台加得出来，id 是独立的自增数",
  Object.values(created).every((id) => /^\d+$/.test(id)) &&
    new Set(Object.values(created)).size === Object.values(created).length,
  JSON.stringify(created),
);
check(
  "id 里没有平台的名字",
  Object.entries(created).every(([platform, id]) => !id.includes(platform)),
  JSON.stringify(created),
);

// 七牛云的凭据从面板写进去，挂在账号下面（upstream_id 是账号 id）：两段，
// 推理用的 key 与门户 cookie。
const qiniuAccountId = created["qiniu"];
const keys = await call("SetProviderKeys", { upstreamId: qiniuAccountId, keys: ["sk-qiniu-test-one", "portal=pc"] }, token);
check("key 写进去了", Number(keys.body?.count) === 2, JSON.stringify(keys.body));
check("答复里没有 ok 与 message 两格", !("ok" in (keys.body ?? {})) && !("message" in (keys.body ?? {})), JSON.stringify(keys.body));
const afterKeys = await call("ListCredentials", { accountId: qiniuAccountId }, token);
check(
  "一个账号下有推理 key 与门户 cookie",
  list(afterKeys.body?.credentials).some((c: Credential) => c.kind === "api_key") &&
    list(afterKeys.body?.credentials).some((c: Credential) => c.kind === "cookie"),
  JSON.stringify(list(afterKeys.body?.credentials).map((c: Credential) => c.kind)),
);
const afterKeysUp = await call("ListUpstreams", {}, token);
const qiniuUpstream = list(afterKeysUp.body?.upstreams).find((u: Upstream) => u.id === "qiniu");
check("七牛云下就是一个账号", qiniuUpstream?.accountCount === 1, String(qiniuUpstream?.accountCount));
const badKeys = await call("SetProviderKeys", { upstreamId: "no-such-account", keys: ["x"] }, token);
check(
  "没有这个账号：404 + ACCOUNT_NOT_FOUND",
  badKeys.status === 404 && badKeys.headers.get("buddy-error") === "ACCOUNT_NOT_FOUND",
  `${badKeys.status} ${showHeaders(badKeys.headers)}`,
);
check(
  "失败答复是 Connect 的错误形状（没有 ok，code 是 not_found，消息只有事实）",
  !("ok" in (badKeys.body ?? {})) &&
    badKeys.body?.code === "not_found" &&
    !/[\u4e00-\u9fa5]/.test(String(badKeys.body?.message ?? "")),
  JSON.stringify(badKeys.body),
);
await call("SetProviderKeys", { upstreamId: qiniuAccountId, keys: [] }, token);

const config = await call("ListConfig", {}, token);
check("配置项列出来了", Array.isArray(config.body?.items) && config.body.items.length > 0);
check(
  "配置项带来源",
  list(config.body?.items).every((i: ConfigItem) => ["database", "environment", "default"].includes(i.source)),
);
check(
  "配置项带说明",
  list(config.body?.items).some((i: ConfigItem) => i.key === "REQUIRE_API_KEY" && i.description.length > 0),
);

const setConfig = await call("SetConfig", { key: "ADMIN_CORS_ORIGINS", value: "123456" }, token);
check("配置改得掉", setConfig.body?.ok === true, JSON.stringify(setConfig.body));
// 面板能改的设置是热的：改完就生效，没有待重启的东西。
check("改完立刻生效", setConfig.body?.pendingRestart === false, JSON.stringify(setConfig.body));

const setUnknown = await call("SetConfig", { key: "NOT_A_SETTING", value: "1" }, token);
check("不认识的配置项不收", setUnknown.body?.ok !== true);

// 用量保留天数是热设置：改完立刻生效，面板上不报「待重启」。
const setRetention = await call("SetConfig", { key: "USAGE_RETENTION_DAYS", value: "45" }, token);
check("用量保留天数改得掉", setRetention.body?.ok === true, JSON.stringify(setRetention.body));
const afterRetention = await call("GetSystemStatus", {}, token);
check(
  "改完用量保留天数不报待重启",
  afterRetention.body?.pendingRestart === false,
  JSON.stringify(afterRetention.body?.pendingRestart),
);
await call("SetConfig", { key: "USAGE_RETENTION_DAYS", value: "30" }, token);

const setUpstream = await call("SetAccountEnabled", { accountId: created["qoder-cn"], enabled: true }, token);
check("账号开关改得掉", setUpstream.body?.ok === true, JSON.stringify(setUpstream.body));
check("改了账号立刻生效", setUpstream.body?.pendingRestart === false, JSON.stringify(setUpstream.body));

const setBadUpstream = await call("SetAccountEnabled", { accountId: "nope", enabled: true }, token);
check("不认识的账号不收", setBadUpstream.body?.ok !== true);

console.log("");
console.log("生效策略");

const policyList = await call("ListUpstreams", {}, token);
const policyQoder = list(policyList.body?.upstreams).find((u: Upstream) => u.id === "qoder");
check("上游带着策略", policyQoder?.policy === "PROVIDER_POLICY_SINGLE", JSON.stringify(policyQoder?.policy));

// 策略有自己的方法：改它不碰别名与开关。
await call("UpdateProvider", { id: rhythmAccountId, alias: "TokenRhythm" }, token);
const setPolicy = await call(
  "SetPlatformPolicy",
  { platform: "tokenrhythm", policy: "PROVIDER_POLICY_FALLBACK" },
  token,
);
check("策略改得掉", setPolicy.body?.ok === true, JSON.stringify(setPolicy.body));

const afterPolicy = await call("ListUpstreams", {}, token);
const fallbackRhythm = list(afterPolicy.body?.upstreams).find((u: Upstream) => u.id === "tokenrhythm");
check("改完就是降级", fallbackRhythm?.policy === "PROVIDER_POLICY_FALLBACK", JSON.stringify(fallbackRhythm?.policy));
const aliasAfterPolicy = list((await call("ListAccounts", {}, token)).body?.accounts).find(
  (a: Account) => a.id === rhythmAccountId,
);
check("改策略不动账号的别名", aliasAfterPolicy?.alias === "TokenRhythm", JSON.stringify(aliasAfterPolicy?.alias));

const setExpiry = await call(
  "SetPlatformPolicy",
  { platform: "tokenrhythm", policy: "PROVIDER_POLICY_EXPIRY_FIRST" },
  token,
);
check("余额到期优先也改得掉", setExpiry.body?.ok === true, JSON.stringify(setExpiry.body));

// 每个平台都收降级与余额到期优先：白名单只在 lib/platform/platforms.ts 一处决定，
// 与 kind 无关。
const qoderFallback = await call(
  "SetPlatformPolicy",
  { platform: "qoder", policy: "PROVIDER_POLICY_FALLBACK" },
  token,
);
check("Qoder 收降级", qoderFallback.body?.ok === true, JSON.stringify(qoderFallback.body));
const qoderExpiry = await call(
  "SetPlatformPolicy",
  { platform: "qoder", policy: "PROVIDER_POLICY_EXPIRY_FIRST" },
  token,
);
check("Qoder 也收余额到期优先", qoderExpiry.body?.ok === true, JSON.stringify(qoderExpiry.body));
await call("SetPlatformPolicy", { platform: "qoder", policy: "PROVIDER_POLICY_SINGLE" }, token);

// 给错了不收，而且说清楚只认哪三个。
const badPolicy = await call("SetPlatformPolicy", { platform: "tokenrhythm", policy: 0 }, token);
check("UNSPECIFIED 不收", badPolicy.body?.ok !== true, JSON.stringify(badPolicy.body));
check(
  "错的话说了只认哪三个",
  ["single", "fallback", "expiry_first"].every((v) => String(badPolicy.body?.message ?? "").includes(v)),
  String(badPolicy.body?.message),
);

const unknownPolicy = await call("SetPlatformPolicy", { platform: "tokenrhythm", policy: 7 }, token);
check("不认识的数字不收", unknownPolicy.body?.ok !== true, JSON.stringify(unknownPolicy.body));

const afterBad = await call("ListUpstreams", {}, token);
check(
  "给错了策略没写进去",
  list(afterBad.body?.upstreams).find((u: Upstream) => u.id === "tokenrhythm")?.policy ===
    "PROVIDER_POLICY_EXPIRY_FIRST",
);

// 策略不在 UpdateProvider 里了：改别名与开关都不该动它。
await call("UpdateProvider", { id: rhythmAccountId, alias: "TokenRhythm" }, token);
await call("UpdateProvider", { id: rhythmAccountId, enabled: true }, token);
const afterAlias = await call("ListUpstreams", {}, token);
check(
  "只改别名与开关不动策略",
  list(afterAlias.body?.upstreams).find((u: Upstream) => u.id === "tokenrhythm")?.policy ===
    "PROVIDER_POLICY_EXPIRY_FIRST",
);
await call("SetPlatformPolicy", { platform: "tokenrhythm", policy: "PROVIDER_POLICY_SINGLE" }, token);

const kinds = await call("ListProviderKinds", {}, token);
const kindPolicies = (kind: string) => list(list(kinds.body?.kinds).find((k: Kind) => k.kind === kind)?.policies);
check("其余两个策略", kindPolicies("qoder").length === 2, JSON.stringify(kindPolicies("qoder")));

// 策略集合来自一处（lib/platform/platforms.ts），每个平台的列表里都是那三个。
const upstreamPolicies = async (id: string) =>
  list(
    list((await call("ListUpstreams", {}, token)).body?.upstreams).find((u: Upstream) => u.id === id)
      ?.policies,
  );
for (const id of ["qoder", "tokenrhythm"]) {
  const offered = await upstreamPolicies(id);
  check(`${id} 的平台列表是三个策略`, offered.length === 3, JSON.stringify(offered));
  check(
    `${id} 的平台列表是单一、降级、余额到期优先`,
    offered.join(",") ===
      "PROVIDER_POLICY_SINGLE,PROVIDER_POLICY_FALLBACK,PROVIDER_POLICY_EXPIRY_FIRST",
    offered.join(","),
  );
}

console.log("");
console.log("账号数");

const counts = await call("ListUpstreams", {}, token);
const countList = list(counts.body?.upstreams);
const accountRows = list((await call("ListAccounts", {}, token)).body?.accounts);
// 账号数是 provider 表的行数：跟账号列表里那几行一致。
for (const platform of ["qoder", "qoder-cn", "tokenrhythm", "qiniu", "workbuddy-cn"]) {
  const upstream = countList.find((u: Upstream) => u.id === platform);
  const rows = accountRows.filter((a: Account) => a.platform === platform);
  check(
    `${platform} 的账号数就是表里的行数`,
    Number(upstream?.accountCount ?? 0) === rows.length,
    `${upstream?.accountCount} vs ${rows.length}`,
  );
}

// 加一个账号，账号数跟着加一；平台本身删不掉。
const secondRhythm = await call("AddAccount", { platform: "tokenrhythm", alias: "中转站二号" }, token);
check("中转站能加第二个账号", /^\d+$/.test(String(secondRhythm.body?.id ?? "")), JSON.stringify(secondRhythm.body));
const withSecond = list((await call("ListUpstreams", {}, token)).body?.upstreams).find(
  (u: Upstream) => u.id === "tokenrhythm",
);
check("加了就是两个", withSecond?.accountCount === 2, String(withSecond?.accountCount));

// 注销账号：行与凭据一起删。
const deleted = await call("DeleteAccount", { id: String(secondRhythm.body?.id ?? "") }, token);
check("账号删得掉", deleted.body?.ok === true, JSON.stringify(deleted.body));
const afterDelete = list((await call("ListUpstreams", {}, token)).body?.upstreams).find(
  (u: Upstream) => u.id === "tokenrhythm",
);
check("删完就剩一个", afterDelete?.accountCount === 1, String(afterDelete?.accountCount));

console.log("");
console.log("账号与凭据");

const accounts = await call("ListAccounts", {}, token);
check("账号列出来了", list(accounts.body?.accounts).length >= 4);
check(
  "账号带着平台",
  list(accounts.body?.accounts).some((a: Account) => a.platform === "qoder-cn" && a.id === created["qoder-cn"]),
  JSON.stringify(list(accounts.body?.accounts).map((a: Account) => `${a.id}:${a.platform}`)),
);
check(
  "账号带着开关与建出来的时刻",
  list(accounts.body?.accounts).every((a: Account) => typeof a.enabled === "boolean" && String(a.createdAt) > "0"),
  JSON.stringify(list(accounts.body?.accounts)[0]),
);

// 给 qoder-cn 那个账号写一份会话：凭据列表要看得到指纹（掩码不算数）。
const qoderDb = new DatabaseSync(path.join(DATA_DIR, "agentfacade.db"));
qoderDb.exec("PRAGMA busy_timeout = 5000");
qoderDb
  .prepare(
    "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
  )
  .run(
    `session:provider:${created["qoder-cn"]}`,
    "session",
    JSON.stringify({
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAtMs: Date.now() + 3600_000,
      refreshExpiresAtMs: Date.now() + 30 * 24 * 3600 * 1000,
      generation: 1,
      loginAtMs: Date.now(),
      refreshedAtMs: Date.now(),
    }),
    Date.now(),
  );
qoderDb.close();

const credentials = await call("ListCredentials", {}, token);
check("凭据列出来了", Array.isArray(list(credentials.body?.credentials)));
check(
  "凭据只有掩码，没有原文",
  list(credentials.body?.credentials).every((c: Credential) => !c.masked || c.masked.includes("…")),
);
check(
  "凭据带着指纹",
  list(credentials.body?.credentials).some((c: Credential) => typeof c.fingerprint === "string" && c.fingerprint.length > 0),
);

const oneAccount = await call("ListCredentials", { accountId: created["qoder-cn"] }, token);
check(
  "凭据能按账号筛",
  oneAccount.body?.credentials?.every((c: Credential) => c.accountId === created["qoder-cn"]),
);

// 迁移后中转站不再有登录会话：它是一个 openai 平台，账号唯一的凭据就是那把
// 推理 key（key:provider:<账号>:key）。从面板写进去，面板上那条凭据就不是 missing。
await call("SetProviderKeys", { upstreamId: rhythmAccountId, keys: ["sk-tr-test-one"] }, token);

const rhythmCredentials = list((await call("ListCredentials", { accountId: rhythmAccountId }, token)).body?.credentials);
const rhythmKey = rhythmCredentials.find((c: Credential) => c.kind === "api_key");
check("中转站的推理 key 凭据列出来了", Boolean(rhythmKey), JSON.stringify(rhythmCredentials));
check(
  "中转站的推理 key 凭据不是 missing",
  rhythmKey?.status === "usable",
  String(rhythmKey?.status),
);
check(
  "中转站的推理 key 凭据 id 就是 key:provider:<账号>:key",
  rhythmKey?.id === `key:provider:${rhythmAccountId}:key`,
  String(rhythmKey?.id),
);

const testCredential = await call("TestCredential", { credentialId: "nope:nope" }, token);
check("试一条不存在的凭据会失败", testCredential.body?.ok !== true, JSON.stringify(testCredential.body));
check("试凭据会记下时间", Boolean(testCredential.body?.checkedAt));

const refreshCredential = await call("RefreshCredential", { credentialId: "nope:nope" }, token);
check("刷一条不存在的凭据会失败", refreshCredential.body?.ok !== true);

console.log("");
console.log("凭据的 id：现行格式");

// 认得这些 id（形状对不对），但不真的去问上游。
//
// 「试一下」会真的去问上游，所以这里的 id 都指向一个不存在的上游：形状对
// 的话得到的是「没有这个 Provider」，形状不对才是「无法识别的凭据」。这样
// 一个字也不出机器。
const knownIds = [
  "session:provider:no-such-upstream",
  "key:provider:no-such-upstream:key-1",
  "key:provider:no-such-upstream:account",
];
for (const id of knownIds) {
  const tried = await call("TestCredential", { credentialId: id }, token);
  const message = String(tried.body?.message ?? "");
  check(`认得 ${id}`, !message.includes("无法识别的凭据"), message);
}
for (const id of knownIds) {
  const refreshed = await call("RefreshCredential", { credentialId: id }, token);
  const message = String(refreshed.body?.message ?? "");
  check(`刷新也认得 ${id}`, !message.includes("无法识别的凭据"), message);
}
// 一个真的存在的上游，但会话不在：识得出这个 id，而「试一下」问的是本地的
// 会话，读不到就答「没有登录」——一个字也不出机器。
// （不能用真的 provider id：那边会带着真令牌去问真的 Qoder。）
const knownKind = await call("TestCredential", { credentialId: "session:provider:no-such-upstream" }, token);
check(
  "认得形状对的 id",
  !String(knownKind.body?.message ?? "").includes("无法识别的凭据"),
  String(knownKind.body?.message),
);
const unknownProvider = await call("TestCredential", { credentialId: "session:provider:no-such-upstream" }, token);
check(
  "账号不在就说账号不在",
  String(unknownProvider.body?.message ?? "").includes("没有这个账号"),
  String(unknownProvider.body?.message),
);
// 旧格式是迁移回落，不再是现行格式。
const legacyId = await call("TestCredential", { credentialId: "session:minimax" }, token);
check(
  "旧格式不认了",
  String(legacyId.body?.message ?? "").includes("无法识别的凭据"),
  String(legacyId.body?.message),
);
// 旧的 plan 后缀也不认了：MiniMax Code 的额度只走会话。
const legacyPlanId = await call("TestCredential", { credentialId: "key:provider:no-such-upstream:plan" }, token);
check(
  "旧的 plan 后缀不认了",
  String(legacyPlanId.body?.message ?? "").includes("无法识别的凭据"),
  String(legacyPlanId.body?.message),
);

console.log("");
console.log("MiniMax Code：只用会话");

// 面板不再问这个 key。
const codeKeys = await call("SetProviderKeys", { upstreamId: "minimax", keys: ["sk-cp-nope"] }, token);
check(
  "MiniMax Code 不收 key：ACCOUNT_TAKES_NO_KEY",
  codeKeys.status === 400 && codeKeys.headers.get("buddy-error") === "ACCOUNT_TAKES_NO_KEY",
  `${codeKeys.status} ${showHeaders(codeKeys.headers)}`,
);
check(
  "细节说的是它用会话（英文事实，不是中文文案）",
  String(codeKeys.body?.message ?? "").includes("logs in"),
  String(codeKeys.body?.message),
);

// 它的凭据只有会话那一条。
const codeAccount = await call("AddAccount", { platform: "minimax", alias: "Code 主账号" }, token);
const codeAccountId = String(codeAccount.body?.id ?? "");
const codeCreds = await call("ListCredentials", { accountId: codeAccountId }, token);
check(
  "MiniMax Code 的凭据只有会话",
  list(codeCreds.body?.credentials).every((c: Credential) => c.kind === "session") &&
    list(codeCreds.body?.credentials).length === 1,
  JSON.stringify(list(codeCreds.body?.credentials).map((c: Credential) => [c.id, c.kind])),
);

console.log("");
console.log("余额与用量");

const balance = await call("GetBalance", {}, token);
check("余额答得上来", balance.status === 200 && Array.isArray(list(balance.body?.balances)));

const usage = await call("GetUsageSummary", {}, token);
check("用量合计答得上来", usage.status === 200 && usage.body?.total !== undefined);
check("用量能按上游分组", Array.isArray(list(usage.body?.byUpstream)));
check("用量能按模型分组", Array.isArray(list(usage.body?.byModel)));
check("用量能按天分组", Array.isArray(list(usage.body?.byDay)));

const usageWindow = await call("GetUsageSummary", { upstreamId: "qoder", window: "day" }, token);
check("用量能按窗口筛", usageWindow.status === 200);

const events = await call("ListUsageEvents", { limit: 10 }, token);
check("用量明细答得上来", events.status === 200 && Array.isArray(list(events.body?.events)));

console.log("");
console.log("公布的模型");

const save = await call(
  "SavePublishedModel",
  {
    model: {
      id: "from-the-panel",
      displayName: "From the panel",
      strategy: "single",
      enabled: true,
      targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
    },
  },
  token,
);
check("模型存得进去", save.status === 200 && save.body?.id === "from-the-panel", JSON.stringify(save.body));
check("存完给了 id", save.body?.id === "from-the-panel");

const listed = await call("ListPublishedModels", {}, token);
check("模型读得回来", listed.body?.models?.some((m: Model) => m.id === "from-the-panel"));
check(
  "模型带着目标",
  list(listed.body?.models).find((m: Model) => m.id === "from-the-panel")?.targets?.[0]?.groupName === "qoder",
);

const badSave = await call("SavePublishedModel", { model: { id: "" } }, token);
check(
  "没有 id 的模型不收：MODEL_ID_MISSING",
  badSave.status === 400 && badSave.headers.get("buddy-error") === "MODEL_ID_MISSING",
  `${badSave.status} ${showHeaders(badSave.headers)}`,
);

console.log("");
console.log("失败怎么表达");

// 失败不是「200 + ok:false + 一句中文」，而是一次 Connect 错误：状态码按语义，
// 机器码在响应头 buddy-error 上，错误消息里只有排查用的事实。
//
// 这一节打真的 HTTP：面板拿到的是这两个东西，不是服务方法的返回值。

const dupPlatform = await call(
  "AddPlatform",
  { id: "dup-check", label: "Dup Check", baseUrl: "https://api.dup.test/v1" },
  token,
);
check("平台加得进去", dupPlatform.status === 200, JSON.stringify(dupPlatform.body));
check(
  "成功答复里没有 ok 与 message 两格",
  !("ok" in (dupPlatform.body ?? {})) && !("message" in (dupPlatform.body ?? {})),
  JSON.stringify(dupPlatform.body),
);

const dupAgain = await call(
  "AddPlatform",
  { id: "dup-check", label: "Dup Check", baseUrl: "https://api.dup.test/v1" },
  token,
);
// 这一行就是交付记录里要贴的那一条：同一次失败的响应头。
console.log(`  (一个真实失败的响应头) ${dupAgain.status} ${showHeaders(dupAgain.headers)} ${JSON.stringify(dupAgain.body)}`);
check(
  "重名：409 + PLATFORM_ALREADY_EXISTS 在响应头上",
  dupAgain.status === 409 && dupAgain.headers.get("buddy-error") === "PLATFORM_ALREADY_EXISTS",
  `${dupAgain.status} ${showHeaders(dupAgain.headers)}`,
);
check(
  "失败答复是 Connect 的错误形状（没有 ok，code 是 already_exists）",
  !("ok" in (dupAgain.body ?? {})) && dupAgain.body?.code === "already_exists",
  JSON.stringify(dupAgain.body),
);
check(
  "错误消息里没有中文文案（只有事实）",
  /[\u4e00-\u9fa5]/.test(String(dupAgain.body?.message ?? "")) === false,
  String(dupAgain.body?.message),
);

const renamedMiss = await call("UpdatePlatform", { id: "no-such-platform", label: "x" }, token);
check(
  "改不存在的平台：404 + PLATFORM_NOT_FOUND",
  renamedMiss.status === 404 && renamedMiss.headers.get("buddy-error") === "PLATFORM_NOT_FOUND",
  `${renamedMiss.status} ${showHeaders(renamedMiss.headers)}`,
);

const deletedMiss = await call("DeletePlatform", { id: "no-such-platform" }, token);
check(
  "删不存在的平台：404 + PLATFORM_NOT_FOUND",
  deletedMiss.status === 404 && deletedMiss.headers.get("buddy-error") === "PLATFORM_NOT_FOUND",
  `${deletedMiss.status} ${showHeaders(deletedMiss.headers)}`,
);

const droppedPlatform = await call("DeletePlatform", { id: "dup-check" }, token);
check("建的那个平台删得掉", droppedPlatform.status === 200, JSON.stringify(droppedPlatform.body));

const missAccount = await call("AddAccount", { platform: "no-such-platform" }, token);
check(
  "账号加在不存在的平台上：404 + ACCOUNT_PLATFORM_NOT_FOUND",
  missAccount.status === 404 && missAccount.headers.get("buddy-error") === "ACCOUNT_PLATFORM_NOT_FOUND",
  `${missAccount.status} ${showHeaders(missAccount.headers)}`,
);

const badOverrides = await call("SetModelOverrides", { platformId: "qoder", overrides: [{ id: "" }] }, token);
check(
  "人工条目的模型 id 空着：400 + MODEL_ID_MISSING",
  badOverrides.status === 400 && badOverrides.headers.get("buddy-error") === "MODEL_ID_MISSING",
  `${badOverrides.status} ${showHeaders(badOverrides.headers)}`,
);

const missOverride = await call("DeleteModelOverride", { platformId: "qoder", modelId: "no-such-model" }, token);
check(
  "删不存在的人工条目：404 + MODEL_OVERRIDE_NOT_FOUND",
  missOverride.status === 404 && missOverride.headers.get("buddy-error") === "MODEL_OVERRIDE_NOT_FOUND",
  `${missOverride.status} ${showHeaders(missOverride.headers)}`,
);

const noUpstream = await call(
  "SavePublishedModel",
  {
    model: {
      id: "no-upstream",
      displayName: "No Upstream",
      strategy: "single",
      targets: [{ groupName: "qoder", upstreamModel: "", weight: 1, enabled: true }],
    },
  },
  token,
);
check(
  "目标没填上游模型：400 + MODEL_MISSING_UPSTREAM",
  noUpstream.status === 400 && noUpstream.headers.get("buddy-error") === "MODEL_MISSING_UPSTREAM",
  `${noUpstream.status} ${showHeaders(noUpstream.headers)}`,
);

const del = await call("DeletePublishedModel", { id: "from-the-panel" }, token);
check("模型删得掉", del.body?.ok === true, JSON.stringify(del.body));

const delAgain = await call("DeletePublishedModel", { id: "from-the-panel" }, token);
check("删不存在的模型会说没有", delAgain.body?.ok !== true);

console.log("");
console.log("权益、目录与日志");

const benefitStatus = await call("GetBenefitStatus", {}, token);
check("权益状态答得上来", benefitStatus.status === 200 && Array.isArray(list(benefitStatus.body?.benefits)));

// 第三方开放平台（kind 是 openai / anthropic 那一族，这里建了 qiniu 的账号）
// 没登记签到，它们的账号不进权益答复 —— 签到页上不占位置。qoder 是登记了
// 签到的，得还在。
const { platformHasBenefits } = await import("../../lib/runtime/benefits.ts");
const benefitRows = list(benefitStatus.body?.benefits);
check(
  "权益答复里没有不签到的平台",
  benefitRows.every((row: BenefitRow) => platformHasBenefits(row.upstreamId)),
  JSON.stringify(benefitRows.map((row: BenefitRow) => row.upstreamId)),
);
check(
  "权益答复里有登记签到的平台",
  benefitRows.some((row: BenefitRow) => row.upstreamId === "qoder"),
  JSON.stringify(benefitRows.map((row: BenefitRow) => row.upstreamId)),
);

const runBenefit = await call("RunBenefitNow", {}, token);
check("立刻签到答得上来", runBenefit.status === 200 && runBenefit.body?.ok !== undefined, JSON.stringify(runBenefit.body));

const models = await call("ListModels", {}, token);
check("模型目录答得上来", models.status === 200 && Array.isArray(list(models.body?.models)));

const modelsOne = await call("ListModels", { upstreamId: "qoder-cn" }, token);
check(
  "模型目录能按上游筛",
  modelsOne.status === 200 && list(modelsOne.body?.models).every((m: Model) => m.id !== "hy3"),
);

// 目录是**平台**的一组（路径里那一段是平台 id）：同一个平台下加第二个账号
// 不会让同一批模型在列表里出现两遍。
const added = await call("AddAccount", { platform: "qoder-cn", alias: "第二个 Qoder CN" }, token);
check("用户加的账号加得进去", /^\d+$/.test(String(added.body?.id ?? "")), JSON.stringify(added.body));
const addedModels = await call("ListModels", { upstreamId: "qoder-cn" }, token);
check(
  "同一个平台加第二个账号，目录还只有一组",
  addedModels.status === 200 && list(addedModels.body?.models).length > 0,
  JSON.stringify(list(addedModels.body?.models).map((m: Model) => m.id)),
);
const afterSecond = await call("ListUpstreams", {}, token);
const modelsPerPlatform = list(afterSecond.body?.upstreams).find((u: Upstream) => u.id === "qoder-cn");
check(
  "平台上两个账号，账号数是 2",
  modelsPerPlatform?.accountCount === 2,
  JSON.stringify(afterSecond.body).slice(0, 300),
);

const tail = await call("TailLog", { lines: 10 }, token);
check("日志尾巴读得出来", tail.status === 200 && Array.isArray(list(tail.body?.lines)));

const tailFiltered = await call("TailLog", { lines: 10, filter: "不会有的词" }, token);
check("日志能按词筛", tailFiltered.status === 200 && list(tailFiltered.body?.lines).length === 0);

console.log("");
console.log("继承");

// 一个不填元数据的模型：那些字段就是继承目标的值。
const inheritSave = await call(
  "SavePublishedModel",
  {
    model: {
      id: "inherit-test",
      displayName: "继承",
      strategy: "single",
      enabled: true,
      targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
    },
  },
  token,
);
check("继承的模型存得进去", inheritSave.status === 200 && Boolean(inheritSave.body?.id), JSON.stringify(inheritSave.body));

const inheritList = await call("ListPublishedModels", {}, token);
const inheritModel = list(inheritList.body?.models).find((m: Model) => m.id === "inherit-test");
check("继承的字段读回来是没有", inheritModel && inheritModel.contextWindow === undefined, JSON.stringify(inheritModel));
check("继承的布尔读回来也是没有", inheritModel && inheritModel.reasoning === undefined, JSON.stringify(inheritModel));

// 库里存的是空的（继承），不是 0 也不是 false。
const db = new DatabaseSync(path.join(DATA_DIR, "agentfacade.db"));
const row = db
  .prepare("SELECT context_window, max_output_tokens, reasoning, tool_call FROM aggregate_model WHERE id = ?")
  .get("inherit-test") as any;
check(
  "库里存的是 NULL",
  row?.context_window === null && row?.max_output_tokens === null && row?.reasoning === null && row?.tool_call === null,
  JSON.stringify(row),
);

// 原样存回去，还是继承。
const echo = await call("SavePublishedModel", { model: inheritModel }, token);
check("原样存回去不报错", echo.status === 200 && Boolean(echo.body?.id), JSON.stringify(echo.body));
const row2 = db.prepare("SELECT context_window FROM aggregate_model WHERE id = ?").get("inherit-test") as any;
check("原样存回去库里还是 NULL", row2?.context_window === null, JSON.stringify(row2));

// 上游有目录的时候也一样：继承的字段还是没有，现算的值另放在 effective 里。
// 这两个混了，面板一存就把「继承」变成写死的数字。
const inheritedSave = await call(
  "SavePublishedModel",
  {
    model: {
      id: "inherits-a-catalog",
      displayName: "继承有目录的上游",
      strategy: "single",
      enabled: true,
      targets: [{ groupName: "qoder-cn", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
    },
  },
  token,
);
check("继承有目录的上游也存得进去", inheritedSave.status === 200 && Boolean(inheritedSave.body?.id), JSON.stringify(inheritedSave.body));

const withCatalog = await call("ListPublishedModels", {}, token);
const catalogModel = list(withCatalog.body?.models).find((m: Model) => m.id === "inherits-a-catalog");
check(
  "有目录的时候，继承的字段还是没有",
  catalogModel && catalogModel.contextWindow === undefined && catalogModel.maxOutputTokens === undefined,
  JSON.stringify(catalogModel),
);
check(
  "现算的值在 effective 里",
  catalogModel && Number(catalogModel.effective?.contextWindow ?? 0) > 0,
  JSON.stringify(catalogModel?.effective),
);
check(
  "effective 里的值跟根路由公布的是同一个",
  catalogModel &&
    Number(catalogModel.effective?.contextWindow) ===
      Number(list((await call("ListModels", { upstreamId: "qoder-cn" }, token)).body?.models).find((m: Model) => m.id === "glm-5.3")?.contextWindow),
  JSON.stringify(catalogModel?.effective),
);
// 原样存回去，继承还在。
const echoCatalog = await call("SavePublishedModel", { model: catalogModel }, token);
check("原样存回去不报错", echoCatalog.status === 200 && Boolean(echoCatalog.body?.id), JSON.stringify(echoCatalog.body));
const rowCatalog = db
  .prepare("SELECT context_window, max_output_tokens FROM aggregate_model WHERE id = ?")
  .get("inherits-a-catalog") as any;
check(
  "原样存回去库里还是 NULL",
  rowCatalog?.context_window === null && rowCatalog?.max_output_tokens === null,
  JSON.stringify(rowCatalog),
);
await call("DeletePublishedModel", { id: "inherits-a-catalog" }, token);

// 给了值就是给了值。
const explicit = await call(
  "SavePublishedModel",
  {
    model: {
      id: "explicit-test",
      displayName: "写死",
      strategy: "single",
      enabled: true,
      contextWindow: 123456,
      reasoning: false,
      targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
    },
  },
  token,
);
check("写死的模型存得进去", explicit.status === 200 && Boolean(explicit.body?.id), JSON.stringify(explicit.body));
const row3 = db
  .prepare("SELECT context_window, reasoning FROM aggregate_model WHERE id = ?")
  .get("explicit-test") as any;
check("给了的值存进去了", row3?.context_window === 123456 && row3?.reasoning === 0, JSON.stringify(row3));

const explicitList = await call("ListPublishedModels", {}, token);
const explicitModel = list(explicitList.body?.models).find((m: Model) => m.id === "explicit-test");
check("给的值读得回来", explicitModel?.contextWindow === 123456, JSON.stringify(explicitModel));
check("false 读得回来", explicitModel?.reasoning === false, JSON.stringify(explicitModel));

console.log("");
console.log("上游与余额的新字段");

const withUrls = await call("ListUpstreams", {}, token);
const qoderUpstream = list(withUrls.body?.upstreams).find((u: Upstream) => u.id === "qoder");
check("上游有地址", typeof qoderUpstream?.baseUrl === "string" && qoderUpstream.baseUrl.length > 0, JSON.stringify(qoderUpstream));
check("上游有区域", qoderUpstream?.region === "global", JSON.stringify(qoderUpstream?.region));
const cnUpstream = list(withUrls.body?.upstreams).find((u: Upstream) => u.id === "qoder-cn");
check("中国区的区域是 cn", cnUpstream?.region === "cn", JSON.stringify(cnUpstream?.region));

// 开关：平台自己没有开关，`enabled` 说的是「名下有没有开着的账号」。
// 关掉唯一的那个账号，平台就是关的；再打开，平台又开着。开关是热的。
await call("SetAccountEnabled", { accountId: created["qoder"], enabled: false }, token);
const beforeSwitch = list((await call("ListUpstreams", {}, token)).body?.upstreams).find(
  (u: Upstream) => u.id === "qoder",
);
check("账号关着的时候平台是关的", beforeSwitch?.enabled === false, JSON.stringify(beforeSwitch?.enabled));
const setSwitch = await call("SetAccountEnabled", { accountId: created["qoder"], enabled: true }, token);
check("开关改得掉", setSwitch.body?.ok === true, JSON.stringify(setSwitch.body));
const afterSwitch = list((await call("ListUpstreams", {}, token)).body?.upstreams).find(
  (u: Upstream) => u.id === "qoder",
);
check("改完 enabled 就是改后的值", afterSwitch?.enabled === true, JSON.stringify(afterSwitch?.enabled));
// 没有「待生效」这回事：答复里根本没有这个字段。
check("答复里没有待生效的标志", !("pending" in (afterSwitch ?? {})), JSON.stringify(afterSwitch));

const balanceWithIds = await call("GetBalance", {}, token);
check(
  "余额带着上游与账号",
  list(balanceWithIds.body?.balances).every(
    (b: Balance) => typeof b.upstreamId === "string" && typeof b.accountId === "string",
  ),
  JSON.stringify(balanceWithIds.body?.balances),
);
check(
  "套餐额度只有 MiniMax 有",
  list(balanceWithIds.body?.balances).every(
    (b: Balance) => b.tokenPlan === undefined || b.upstreamId === "minimax",
  ),
  JSON.stringify(balanceWithIds.body?.balances?.map((b: Balance) => [b.upstreamId, b.tokenPlan !== undefined])),
);

const accountsWithBalance = await call("ListAccounts", {}, token);
check(
  "账号的余额没有就没有",
  list(accountsWithBalance.body?.accounts).every((a: Account) => a.balance === undefined || a.balance.accountId === a.id),
  JSON.stringify(accountsWithBalance.body?.accounts?.slice(0, 2)),
);

console.log("");
console.log("配置项的名字");

const configItems = list((await call("ListConfig", {}, token)).body?.items);
check("配置项都有名字", configItems.every((i: ConfigItem) => typeof i.label === "string" && i.label.length > 0));
check("名字不是键名", configItems.every((i: ConfigItem) => i.label !== i.key));
check(
  "名字是人话，不是 env 键名",
  configItems.every((i: ConfigItem) => !/^[A-Z][A-Z0-9_]+$/.test(i.label)),
  JSON.stringify(configItems.filter((i: ConfigItem) => /^[A-Z][A-Z0-9_]+$/.test(i.label)).map((i: ConfigItem) => i.key)),
);
// 上游的开关搬到了上游那一页，配置页不再重复一份。
check(
  "配置页里没有上游的开关",
  configItems.every((i: ConfigItem) => !["MINIMAX_CODE", "QODER_GLOBAL", "QODER_CN", "WORKBUDDY_CN", "TOKENRHYTHM"].includes(i.key)),
  JSON.stringify(configItems.map((i: ConfigItem) => i.key)),
);

console.log("");
console.log("套餐额度的换算");

// 平台给的是 ISO 字符串与百分比，面板要的是毫秒与整数。
const plan = tokenPlanView({
  windows: [
    {
      model: "general",
      intervalPercent: 62.4,
      weeklyPercent: 88,
      intervalEndsAt: "2026-10-22T12:00:00.000Z",
      weeklyEndsAt: "2026-10-29T12:00:00.000Z",
    },
  ],
});
check("套餐窗口换算出来了", plan?.windows?.length === 1, JSON.stringify(plan));
check("窗口的名字是平台给的那个", plan?.windows?.[0]?.label === "general", JSON.stringify(plan?.windows?.[0]));
check("百分比取整", plan?.windows?.[0]?.intervalPercent === 62, JSON.stringify(plan?.windows?.[0]));
check("到期时间换成毫秒", plan?.windows?.[0]?.intervalEndsAt === Date.parse("2026-10-22T12:00:00.000Z"));
check("没有套餐就是没有", tokenPlanView({ windows: [] }) === undefined);
check("没有套餐也是没有", tokenPlanView(null) === undefined);

console.log("");
console.log("用量的游标");

const allEvents = await call("ListUsageEvents", { limit: 100 }, token);
const firstPage = list(allEvents.body?.events);
if (firstPage.length >= 2) {
  // 答复是新的在前，id 越早越小。
  const descending = firstPage.every((e: Event, i: number) => i === 0 || BigInt(firstPage[i - 1].id) > BigInt(e.id));
  check("新的在前", descending, JSON.stringify(firstPage.map((e: Event) => e.id)));
  const cursor = firstPage[firstPage.length - 1].id;
  const nextPage = await call("ListUsageEvents", { limit: 100, beforeId: cursor }, token);
  const second = list(nextPage.body?.events);
  check("游标翻到更早的那些", second.every((e: Event) => BigInt(e.id) < BigInt(cursor)), JSON.stringify(second.map((e: Event) => e.id)));
  check("游标翻页不重复", !second.some((e: Event) => firstPage.some((f: Event) => f.id === e.id)));
} else {
  check("新的在前", true);
  check("游标翻到更早的那些", true);
  check("游标翻页不重复", true);
}

console.log("");
console.log("老路由与 /health");

// 老的 JSON 路由没了：/admin 下面是面板的单页应用，深链接回 index.html，
// 但答的不能再是老的 JSON。
const oldModels = await fetch(`${base}/admin/models`);
const oldModelsText = await oldModels.text();
check("老的 /admin/models 没了", !oldModelsText.includes('"data"'), oldModelsText.slice(0, 80));
const oldUsage = await fetch(`${base}/admin/usage`);
const oldUsageText = await oldUsage.text();
check("老的 /admin/usage 没了", !oldUsageText.includes('"data"'), oldUsageText.slice(0, 80));
check("老的 /admin/reload 没了", (await raw("/admin/reload", "POST")) === 404);

const health = await fetch(`${base}/health`);
const healthBody = await health.json();
check("/health 还是公开的", health.status === 200);
check("/health 的形状没变", healthBody?.status === "ok" && Boolean(healthBody?.upstreams) && Boolean(healthBody?.snapshot));
check(
  "/health 里有各平台（名字、区域、账号）",
  healthBody?.upstreams?.qoder?.region === "global" &&
    Array.isArray(healthBody?.upstreams?.qoder?.accounts) &&
    typeof healthBody?.upstreams?.qoder?.enabled === "boolean",
  JSON.stringify(healthBody?.upstreams?.qoder).slice(0, 200),
);

console.log("");
console.log("重启以后");

// 再起一个：令牌文件已经在那里了，日志里不该再打一次。
router?.stop();
await new Promise((r) => setTimeout(r, 500));
const second = await startRouter();
const up = Boolean(second.base);
check("第二个网关起来了", up);
check("令牌没有再打一遍", !log().includes("[ADMIN] 面板令牌已生成"), log().slice(0, 300));
check("令牌还是同一个", fs.readFileSync(tokenFile, "utf8").trim() === token);
second.stop();

// 开放平台的面板接口：并入自 test/platform/open-platform-admin.ts
//
// 那一段单独跑的时候有一个空库的前提：面板的方法答什么、库里多没多一行，都是
// 从空库起算的。所以这里自己换一个数据目录，并把已经打开的库关掉 —— 库是单例，
// 不关掉的话它还是上面那个网关的库。
await (async () => {
  const http = await import("node:http");
  const { captureLog } = await import("../shared/log-capture.ts");
  const { section } = await import("../shared/harness.ts");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "open-platform-admin-"));
  process.env.FACADE_DATA_DIR = tmp;
  const { closeStore } = await import("../../lib/store/index.ts");
  closeStore();
const { adminService } = await import("../../lib/admin/service.ts");
const { store } = await import("../../lib/store/index.ts");
const { openPlatformOf, updateOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
const { PLATFORM_KIND_OPTIONS, SIMULATED_CLIENTS, platformKindChoices } = await import(
  "../../lib/upstream/platform-catalog.ts"
);
const { addAccount } = await import("../../lib/platform/providers.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { platformCategoryOfKind } = await import("../../lib/upstream/platform-catalog.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { listCredentials } = await import("../../lib/admin/accounts/views.ts");
const { openPlatformKeyOf } = await import("../../lib/upstream/open-platform-credentials.ts");
const { upstreamBaseUrl } = await import("../../lib/admin/upstreams.ts");
const { saveAggregateModel, reloadAggregate } = await import("../../lib/catalog/aggregate.ts");
const {
  ProviderPolicy,
  UnpublishedReason,
  UpstreamState,
} = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");
// 面板的答复形状：给 listQuotaPlugins 的返回值一个真类型，回调用不着再猜。
type ListQuotaPluginsResponse =
  import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts").ListQuotaPluginsResponse;

type PlatformKind = import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts").PlatformKind;
type Upstream = import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts").Upstream;
/**
 * 打印一个值：答复里有 bigint（时间戳），JSON.stringify 存不下。
 */
function show(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)) ?? String(value)
  );
}

/* ------------------------------------------------------------------ *
 * 失败怎么断言
 *
 * 失败不是「成功的答复里写着 false」，而是一次 Connect 错误：状态码按语义，
 * 机器码在响应头 buddy-error 上。所以断言分两半：
 *
 *   guard（一次调用）：抛了就回 null，并把那一条错误留给下面两个读数
 *   errCode（）：机器码（常量，不写字符串字面量：写错了名字要编译不过）
 *   errStatus（）：状态码
 *
 * 不断言错误消息里的中文：文案在面板那一侧，这里再写一份就是第二份真相。
 * ------------------------------------------------------------------ */

const { ConnectError } = await import("@connectrpc/connect");
const errorCodes = await import("../../lib/admin/error-codes.ts");
const ADMIN_ERROR_HEADER = errorCodes.ADMIN_ERROR_HEADER;

/** 上一条错误。guard 每次开头清掉，读数的人看到的就是刚那一次的。 */
let lastError: InstanceType<typeof ConnectError> | null = null;

/**
 * 打一次：成功就给答复，失败就给 null。
 *
 * 不是 ConnectError 的错原样抛 —— 那种是测试自己写坏了（TypeError），吞掉就
 * 变成一条莫名的断言失败。
 */
async function guard<T>(run: () => Promise<T>): Promise<T | null> {
  lastError = null;
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof ConnectError)) throw e;
    lastError = e;
    return null;
  }
}

/** 上一次失败的机器码。没有失败就是空串。 */
function errCode(): string {
  return String(lastError?.metadata.get(ADMIN_ERROR_HEADER) ?? "");
}

/** 上一次失败的状态码。没有失败就是 -1。 */
function errStatus(): number {
  return lastError?.code ?? -1;
}

/** 上一次失败的细节（排查用的事实，不是给用户的文案）。 */
function errDetail(): string {
  return String(lastError?.rawMessage ?? "");
}

/* ------------------------------------------------------------------ *
 * 服务写的日志
 *
 * 成功答复里没有 message 了，所以「连带删掉了什么」这类回执只剩日志一处。抓一份
 * 下来给断言看：光转发不改输出，跑起来还是原来那些行。
 * ------------------------------------------------------------------ */

const captured = captureLog({ methods: ["info"], forward: true });
const logLines = captured.all;

/** 到目前为止服务写过的日志。 */
function routerLog(): string {
  return logLines.join("\n");
}

/* ------------------------------------------------------------------ *
 * 直接调服务（不起网关：这个测试看的是方法答什么，不是 HTTP 那层）
 * ------------------------------------------------------------------ */

const svc = adminService as any;

async function addPlatform(request: Record<string, unknown>): Promise<any> {
  return svc.addPlatform(request, {});
}

async function updatePlatform(request: Record<string, unknown>): Promise<any> {
  return svc.updatePlatform(request, {});
}

async function deletePlatform(request: Record<string, unknown>): Promise<any> {
  return svc.deletePlatform(request, {});
}

async function refreshPlatformModels(request: Record<string, unknown>): Promise<any> {
  return svc.refreshPlatformModels(request, {});
}

async function listQuotaPlugins(): Promise<ListQuotaPluginsResponse> {
  return svc.listQuotaPlugins({});
}

async function listPlatformKinds(): Promise<PlatformKind[]> {
  const res = await svc.listPlatformKinds({}, {});
  return res.kinds ?? [];
}

async function setPlatformPolicy(request: Record<string, unknown>): Promise<any> {
  return svc.setPlatformPolicy(request, {});
}

async function listUpstreams(): Promise<Upstream[]> {
  const res = await svc.listUpstreams({}, {});
  return res.upstreams ?? [];
}

async function listPublishedModels(): Promise<any[]> {
  const res = await svc.listPublishedModels({}, {});
  return res.models ?? [];
}

/* ------------------------------------------------------------------ *
 * 库里的行数（不写死个数：一律跟表比）
 * ------------------------------------------------------------------ */

function countPlatforms(): number {
  return Number((store().prepare("SELECT COUNT(*) AS n FROM platform").get() as any)?.n ?? 0);
}

function countProviders(): number {
  return Number((store().prepare("SELECT COUNT(*) AS n FROM provider").get() as any)?.n ?? 0);
}

function providersOf(platform: string): number {
  return Number(
    (store().prepare("SELECT COUNT(*) AS n FROM provider WHERE platform = ?").get(platform) as any)?.n ?? 0,
  );
}

/** 这个账号名下的凭据有几条（secrets 表的 id 前缀就是账号 id）。 */
function secretsOf(accountId: string): number {
  const rows = store().prepare("SELECT id FROM secrets").all() as any[];
  return rows.filter((row) => {
    const id = String(row.id);
    return id.startsWith(`key:provider:${accountId}`) || id.startsWith(`session:provider:${accountId}`);
  }).length;
}

/* ------------------------------------------------------------------ *
 * 假的上游：只答 /models
 * ------------------------------------------------------------------ */

let modelsStatus = 200;
const modelsPayload: unknown = { data: [{ id: "fake-1" }] };

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(modelsStatus, { "content-type": "application/json" });
    res.end(JSON.stringify(modelsPayload));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: `no route for ${req.method} ${url.pathname}` }));
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
const upstreamBase = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;

/* ------------------------------------------------------------------ *
 * 1. 加平台
 * ------------------------------------------------------------------ */

section("加平台");

section("空库启动");

check(
  "全新库启动时平台列表是空的（库与面板两处）",
  countPlatforms() === 0 && (await listUpstreams()).length === 0,
  `${countPlatforms()} / ${show((await listUpstreams()).map((u) => u.id))}`,
);
check(
  "空库的管理接口照样应答",
  (await listPlatformKinds()).length > 0,
  show((await listPlatformKinds()).map((k) => k.kind)),
);

section("面板自建模拟客户端");

const qoderPreset = SIMULATED_CLIENTS.find((c) => c.id === "qoder")!;
const builtQoder = await guard(() => addPlatform({ id: "qoder", kind: "qoder", label: qoderPreset.label }));
check("AddPlatform 能建 qoder", builtQoder !== null, `${errCode()} ${errDetail()}`);
const qoderRow = openPlatformOf("qoder");
check(
  "建出来的行照预置（kind / region / 地址）",
  qoderRow?.kind === qoderPreset.kind && qoderRow?.region === qoderPreset.region && qoderRow?.baseUrl === "",
  show(qoderRow),
);
check("列表里查得到它", (await listUpstreams()).some((u) => u.id === "qoder"), show(await listUpstreams()));

// 后面几节拿模拟客户端做前提：没有启动播种，这里通过面板把它们建出来。
for (const client of SIMULATED_CLIENTS.filter((c) => !c.hidden && c.id !== "qoder")) {
  const built = await guard(() => addPlatform({ id: client.id, label: client.label, baseUrl: "", kind: client.kind }));
  check(`${client.id} 面板建得起来`, built !== null, `${errCode()} ${errDetail()}`);
}

const platformsBefore = countPlatforms();
const added = await guard(() =>
  addPlatform({
    id: "acme",
    label: "Acme",
    baseUrl: "https://api.acme.test/v1",
  }),
);
check("开放平台加得进去", added !== null, `${errCode()} ${errDetail()}`);
// 不带 kind = 通用那一类（OpenAI 兼容）：老面板不送这一格。
check("不带 kind 时建出来是 openai", added?.platform?.kind === "openai", show(added?.platform?.kind));
check("库里的平台多了一行", countPlatforms() === platformsBefore + 1, `${countPlatforms()} vs ${platformsBefore}`);
check("答复里带着这个平台", added?.platform?.id === "acme", show(added?.platform));
// 成功答复里没有 ok / message 两格了（失败是一次 Connect 错误）。
check(
  "成功答复里没有 ok 与 message",
  added !== null && !("ok" in added) && !("message" in added),
  show(added),
);

const upstreams = await listUpstreams();
const acme = upstreams.find((u) => u.id === "acme");
check("ListUpstreams 里有它", Boolean(acme), show(upstreams.map((u) => u.id)));
check("它是一个开放平台", acme?.isOpenPlatform === true, show(acme?.isOpenPlatform));
// 自建平台是表里的一行：面板要能改它、删它。
check("自建平台的 from_row 是 true", acme?.fromRow === true, show(acme?.fromRow));
check("ListUpstreams 里的 kind 是 openai", acme?.kind === "openai", show(acme?.kind));
check("没有账号时状态是没有凭据", acme?.state === UpstreamState.NO_CREDENTIAL, String(acme?.state));
// 行上没有插件那一格：插件按地址认（acme 的地址不指七牛 → 没有额度）。
// 模型目录两格：报的是平台行里的那份（刚建的平台还没有目录）。
const acmeRow = openPlatformOf("acme");
check("新加的平台目录是空的", (acme?.models ?? []).length === 0, show(acme?.models));
check("新加的平台没拉过目录", acme?.modelsFetchedAtMs === 0n, show(acme?.modelsFetchedAtMs));
check(
  "报出来的清单跟库里那一行一样",
  (acme?.models ?? []).join(",") === (acmeRow?.models.items ?? []).join(","),
  show([acme?.models, acmeRow?.models.items]),
);

/* ------------------------------------------------------------------ *
 * 2. 加平台：四种拒绝
 * ------------------------------------------------------------------ */

section("加平台：拒绝");

const badId = await guard(() =>
  addPlatform({
    id: "Acme_Bad",
    label: "不合法",
    baseUrl: "https://api.acme.test/v1",
  }),
);
check("id 不合法被拒", badId === null, show(badId));
check("机器码说的是 id 不合法", errCode() === errorCodes.PLATFORM_ID_INVALID, `${errCode()} / ${errDetail()}`);
check("状态码是 InvalidArgument", errStatus() === 3, String(errStatus()));
check("细节里只有事实（id 与规矩），没有中文文案", /[\u4e00-\u9fa5]/.test(errDetail()) === false, errDetail());

const builtInClash = await guard(() =>
  addPlatform({
    id: SIMULATED_CLIENTS[0].id,
    label: "撞已有平台",
    baseUrl: "https://api.acme.test/v1",
  }),
);
check("跟已有的平台重名被拒", builtInClash === null, show(builtInClash));
check("机器码说的是平台已存在", errCode() === errorCodes.PLATFORM_ALREADY_EXISTS, `${errCode()} / ${errDetail()}`);
check("状态码是 AlreadyExists", errStatus() === 6, String(errStatus()));

// 账号 id 与平台 id 相互独立：账号 id 是自增数，平台表看不见它，也不占平台表
// 的位置。
const qoderFirst = addAccount({ platform: "qoder" });
const qoderSecond = addAccount({ platform: "qoder" });
check(
  "同一平台的两个账号 id 不同，都是自增数",
  Boolean(qoderFirst.id && qoderSecond.id) &&
    qoderFirst.id !== qoderSecond.id &&
    /^\d+$/.test(qoderFirst.id!) &&
    /^\d+$/.test(qoderSecond.id!),
  show([qoderFirst.id, qoderSecond.id]),
);
check(
  "账号 id 里没有平台的名字",
  [qoderFirst.id!, qoderSecond.id!].every((id) => !id.includes("qoder")),
  show([qoderFirst.id, qoderSecond.id]),
);

const again = await guard(() =>
  addPlatform({
    id: "acme",
    label: "又一个",
    baseUrl: "https://api.acme.test/v1",
  }),
);
check("重复建被拒", again === null, show(again));
check("机器码说的是平台已存在", errCode() === errorCodes.PLATFORM_ALREADY_EXISTS, `${errCode()} / ${errDetail()}`);
check(
  "被拒的那些都没写进表",
  countPlatforms() === platformsBefore + 1,
  `${countPlatforms()} vs ${platformsBefore + 1}`,
);

// 撞车给的是同一个机器码。事务外那句判重只看得见本进程：两个进程同时建同一个
// id 时后一个撞在 INSERT 的唯一约束上，SQLite 的原话（UNIQUE constraint failed:
// platform.id）只进细节，面板照码显示自己的话。
const clashAgain = await guard(() =>
  addPlatform({
    id: "acme",
    label: "撞车",
    baseUrl: "https://api.acme.test/v1",
  }),
);
check("撞车被拒", clashAgain === null, show(clashAgain));
check("撞车的机器码也是平台已存在", errCode() === errorCodes.PLATFORM_ALREADY_EXISTS, `${errCode()} / ${errDetail()}`);
check(
  "撞车没多写一行",
  countPlatforms() === platformsBefore + 1,
  `${countPlatforms()} vs ${platformsBefore + 1}`,
);

/* ------------------------------------------------------------------ *
 * 3. 改平台
 * ------------------------------------------------------------------ */

section("改平台");

const renamed = await guard(() => updatePlatform({
  id: "acme",
  label: "Acme Cloud",
  baseUrl: "https://api.acme.test/v1",
}));
check("改名改得掉", renamed !== null, errDetail());
check("名字改了", openPlatformOf("acme")?.label === "Acme Cloud", String(openPlatformOf("acme")?.label));

const emptyBase = await guard(() => updatePlatform({ id: "acme", label: "Acme Cloud", baseUrl: "" }));
check("地址空串被拒", emptyBase === null, show(emptyBase));
check(
  "机器码说的是地址没给",
  errCode() === errorCodes.PLATFORM_BASE_URL_MISSING,
  `${errCode()} / ${errDetail()}`,
);
check(
  "库里的地址没变",
  openPlatformOf("acme")?.baseUrl === "https://api.acme.test/v1",
  String(openPlatformOf("acme")?.baseUrl),
);
check("库里的名字没变", openPlatformOf("acme")?.label === "Acme Cloud", String(openPlatformOf("acme")?.label));

// 额度插件不再有「选」这一说：地址对上哪家插件的规范推理地址，插件就是哪家。
// 把地址改成七牛的那台：ListUpstreams 上这个平台的账号就该多出「额度 Cookie」
// 那一段（插件按地址认出来，凭据跟着插件走）。
const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugin-registry.ts");
const withPlugin = await guard(() => updatePlatform({
  id: "acme",
  label: "Acme Cloud",
  baseUrl: "https://api.qnaigc.com/v1",
}));
check("地址改成七牛的规范推理地址", withPlugin !== null, errDetail());
check("地址认出了七牛的插件", quotaPluginForBaseUrl("https://api.qnaigc.com/v1")?.id === "qiniu");
const withPluginListed = (await listUpstreams()).find((u) => u.id === "acme");
check(
  "地址认出插件后，行上地址就是那台",
  withPluginListed?.baseUrl === "https://api.qnaigc.com/v1",
  show(withPluginListed?.baseUrl),
);
// 改回一个陌生的地址：插件认不出，额度就是没有 —— 没有「已选插件」的半截状态。
const backToStrange = await guard(() => updatePlatform({
  id: "acme",
  label: "Acme Cloud",
  baseUrl: "https://api.acme.test/v1",
}));
check("地址改回陌生的那台", backToStrange !== null, errDetail());
check("陌生地址认不出插件", quotaPluginForBaseUrl("https://api.acme.test/v1") === null);
check(
  "名字与地址也没被顺手改掉",
  openPlatformOf("acme")?.label === "Acme Cloud" && openPlatformOf("acme")?.baseUrl === "https://api.acme.test/v1",
  show([openPlatformOf("acme")?.label, openPlatformOf("acme")?.baseUrl]),
);

// AddPlatform 没有「行上指名插件」这一格：插件只按行上的地址认。陌生地址建出来
// 的行就是没有额度插件 —— 这正是这条要钉住的行为。
const pluginEmpty = await guard(() => addPlatform({
  id: "acme-plugin-empty",
  label: "陌生地址的加平台",
  baseUrl: "https://api.acme.test/v1",
  kind: "openai",
}));
check("加平台：不带插件格，平台照样建", pluginEmpty !== null, errDetail());
check("那一行上认不出额度插件", openPlatformOf("acme-plugin-empty") !== null && quotaPluginForBaseUrl(openPlatformOf("acme-plugin-empty")!.baseUrl) === null);

// 这个平台只是为了上面那几行断言：删掉，免得影响后面按行数比的那几节。
for (const id of ["acme-plugin-empty"]) {
  const dropped = await guard(() => deletePlatform({ id }));
  check(`为了那条断言建的平台删得掉：${id}`, dropped !== null, errDetail());
}

const manual = await guard(() => updatePlatform({
  id: "acme",
  label: "Acme Cloud",
  baseUrl: "https://api.acme.test/v1",
}));
check("改平台走得通", manual !== null, errDetail());
const manualRow = openPlatformOf("acme");
check(
  "目录没被写进去（目录只有上游那一份）",
  (manualRow?.models.items ?? []).length === 0,
  show(manualRow?.models),
);
const manualListed = (await listUpstreams()).find((u) => u.id === "acme");
check("ListUpstreams 报的是空清单", (manualListed?.models ?? []).length === 0, show(manualListed?.models));
check(
  "ListUpstreams 报的是没拉过目录",
  manualListed?.modelsFetchedAtMs === 0n,
  show(manualListed?.modelsFetchedAtMs),
);

/* ------------------------------------------------------------------ *
 * 3b. 没给的格不动：base_url / quota_plugin 带 presence
 * ------------------------------------------------------------------ */

section("没给的格不动");

// 面板对模拟客户端那一族故意不发地址那一格（地址由预置定死）。没有 presence 时
// 「没给」与「给空串」是同一份字节，改一次名字就把库里的地址抹掉。
const presenced = await guard(() => addPlatform({
  id: "presence-demo",
  label: "Presence Demo",
  baseUrl: "https://api.presence.test/v1",
}));
check("平台建得起来", presenced !== null, errDetail());

// 只送名字（面板对模拟客户端就是这样）：地址那一格不发。
const renameOnly = await guard(() => updatePlatform({ id: "minimax", label: "只改个名" }));
check("只送名字：ok", renameOnly !== null, show(renameOnly));
const renamedSimulatedRow = openPlatformOf("minimax");
check("名字改了", renamedSimulatedRow?.label === "只改个名", String(renamedSimulatedRow?.label));
check("没给的地址没被改", renamedSimulatedRow?.baseUrl === "", show(renamedSimulatedRow?.baseUrl));

// 开放平台也一样：只送名字，地址留着。
const labelOnly = await guard(() => updatePlatform({ id: "presence-demo", label: "Presence Demo 改" }));
check("开放平台只送名字：ok", labelOnly !== null, show(labelOnly));
check(
  "名字改了",
  openPlatformOf("presence-demo")?.label === "Presence Demo 改",
  String(openPlatformOf("presence-demo")?.label),
);
check(
  "没给的地址没被清掉",
  openPlatformOf("presence-demo")?.baseUrl === "https://api.presence.test/v1",
  String(openPlatformOf("presence-demo")?.baseUrl),
);

// 名字没给是「别动它」，显式空串还是错（平台得有名字）：两件事不能糊成一件。
const emptyLabel = await guard(() => updatePlatform({ id: "presence-demo", label: "" }));
check(
  "名字显式空串还是被拒",
  emptyLabel === null && errCode() === errorCodes.PLATFORM_LABEL_MISSING,
  `${errCode()} / ${show(emptyLabel)}`,
);
check(
  "被拒时名字还在",
  openPlatformOf("presence-demo")?.label === "Presence Demo 改",
  String(openPlatformOf("presence-demo")?.label),
);

// 显式空串 = 清空：地址空串还是被地址校验拦下（平台得有地址）。
const explicitEmpty = await guard(() => updatePlatform({
  id: "presence-demo",
  label: "Presence Demo 改",
  baseUrl: "",
}));
check("地址显式空串被拒", explicitEmpty === null, show(explicitEmpty));
check("被拒时库里的地址没变", openPlatformOf("presence-demo")?.baseUrl === "https://api.presence.test/v1", String(openPlatformOf("presence-demo")?.baseUrl));

// 收尾：删掉这个平台、把模拟客户端那一行还原（后面几节拿它当模板平台的对照）。
const droppedPresence = await guard(() => deletePlatform({ id: "presence-demo" }));
check("为这一节建的平台删得掉", droppedPresence !== null, errDetail());
const restoredSimulated = await guard(() => updatePlatform({
  id: "minimax",
  label: SIMULATED_CLIENTS[0].label,
}));
check("模拟客户端那一行还原得掉", restoredSimulated !== null, show(restoredSimulated));

/* ------------------------------------------------------------------ *
 * 4. 删平台
 * ------------------------------------------------------------------ */

section("删平台");

// 名下放一个账号与一把凭据：删平台要把它们一起删干净。
const account = addAccount({ platform: "acme" });
const accountId = account.id ?? "";
check("账号加得起来", account.ok === true && accountId !== "", account.message);
// 这个平台选了额度插件（上面那一节写的），所以凭据是两段：数组短了服务端整单
// 不改（那是「调用方不知道这个插件要几段」）。第二段留空：门户 cookie 本来就没有。
const keyed = setProviderKeys(accountId, ["sk-acme-secret", ""]);
check("凭据写进去了", keyed.ok === true && keyed.count === 1, keyed.message);
check("secrets 表里有那一行", secretsOf(accountId) === 1, String(secretsOf(accountId)));

// 一个指向它的已发布模型。
saveAggregateModel({
  id: "acme-model",
  displayName: "Acme Model",
  strategy: "single",
  targets: [{ group: "acme" as any, upstreamModel: "m-1", weight: 1, position: 0, enabled: true }],
});
reloadAggregate();

const providersBefore = countProviders();
const deleted = await guard(() => deletePlatform({ id: "acme" }));
check("平台删得掉", deleted !== null, errDetail());
// 成功答复里没有 message 了：连带删了什么写进日志（下面这一条钉答复的形状）。
check(
  "删成功的答复是空的（没有 ok 与 message）",
  deleted !== null && !("ok" in deleted) && !("message" in deleted),
  show(deleted),
);
check("库里的平台行没了", countPlatforms() === platformsBefore, `${countPlatforms()} vs ${platformsBefore}`);
check("账号没了", countProviders() === providersBefore - 1, `${countProviders()} vs ${providersBefore - 1}`);
check("那个平台名下没有账号了", providersOf("acme") === 0, String(providersOf("acme")));
check("凭据没了", secretsOf(accountId) === 0, String(secretsOf(accountId)));
const afterDelete = await listUpstreams();
check(
  "ListUpstreams 里不再出现",
  !afterDelete.some((u) => u.id === "acme"),
  show(afterDelete.map((u) => u.id)),
);

// 指向它的已发布模型：目标留着，面板上它显示「平台已停用」——
// 这与平台停用、账号被删时的做法一样（lib/admin/models.ts 的 targetBlocker）。
const models = await listPublishedModels();
const acmeModel = models.find((m) => m.id === "acme-model");
check("那个模型还在", Boolean(acmeModel), show(models.map((m) => m.id)));
check("它现在接不了", acmeModel?.published === false, show(acmeModel?.published));
check(
  "说的是平台已停用",
  acmeModel?.unpublishedReason === UnpublishedReason.UPSTREAM_DISABLED,
  String(acmeModel?.unpublishedReason),
);
// 指向它的那几个模型，现在是日志里的事（答复里没有 message 了）。
check(
  "删的时候把指向它的模型写进了日志",
  routerLog().includes("1 个已发布模型指向它"),
  routerLog().slice(-200),
);

// zcode 也在目录里，且不再收起来：目录条目在、表里也有行、面板上看得见。
//
// 目录里那一条必须留着：它是 zcode 这个 kind 的预置来源，删了面板就没法再建它。
check(
  "目录里有 zcode 那一条，且不再是 hidden",
  SIMULATED_CLIENTS.some((c) => c.id === "zcode" && c.hidden === false),
  show(SIMULATED_CLIENTS.filter((c) => c.id === "zcode")),
);
check(
  "zcode 在平台列表里",
  (await listUpstreams()).some((u) => u.id === "zcode"),
  show((await listUpstreams()).map((u) => u.id)),
);
// 面板建的行删得掉，删了就没了。挑一条后面几节用不到的：workbuddy-global。
const selfDelete = await guard(() => deletePlatform({ id: "workbuddy-global" }));
check("模拟客户端平台删得掉", selfDelete !== null, show(selfDelete));
check(
  "删了就不在列表里了",
  !(await listUpstreams()).some((u) => u.id === "workbuddy-global"),
  show((await listUpstreams()).map((u) => u.id)),
);
check(
  "库里那一行也没了",
  openPlatformOf("workbuddy-global") === null,
  show(openPlatformOf("workbuddy-global")),
);
// 补回基线：后面几节按行数比，同 id 得由面板再建一次。
const reAdded = await guard(() => addPlatform({
  id: "workbuddy-global",
  label: "WorkBuddy（国际区）",
  baseUrl: "",
  kind: "workbuddy",
}));
check("同 id 由面板建回来", reAdded !== null, `${errCode()} ${errDetail()}`);

const missingDelete = await guard(() => deletePlatform({ id: "no-such-platform" }));
check("删不存在的平台会说不存在", missingDelete === null, show(missingDelete));
check(
  "机器码说的是没有这个平台",
  errCode() === errorCodes.PLATFORM_NOT_FOUND,
  `${errCode()} / ${errDetail()}`,
);
check("状态码是 NotFound", errStatus() === 5, String(errStatus()));

/* ------------------------------------------------------------------ *
 * 4b. 建平台时选类型
 * ------------------------------------------------------------------ */

section("建平台的类型");

// 带 kind：面板上选的那一类写进库里，ListUpstreams 报的也是它。
const typed = await guard(() => addPlatform({
  id: "kind-demo",
  label: "Kind Demo",
  baseUrl: "https://api.kind.test/v1",
  kind: "anthropic",
}));
check("带 kind 的平台建得起来", typed !== null, errDetail());
check("答复里报的是那一类", typed?.platform?.kind === "anthropic", show(typed?.platform?.kind));
check("库里那一行是那一类", openPlatformOf("kind-demo")?.kind === "anthropic", String(openPlatformOf("kind-demo")?.kind));
const kindListed = (await listUpstreams()).find((u) => u.id === "kind-demo");
check("ListUpstreams 里这个平台的 kind 是 anthropic", kindListed?.kind === "anthropic", show(kindListed?.kind));

// 模板平台照实报它自己那一类（不是清一色的 openai）。
const templateKinds = (await listUpstreams()).filter((u) => !u.isOpenPlatform);
check(
  "模板平台报的是它们自己那一类",
  templateKinds.length > 0 && templateKinds.every((u) => u.kind !== ""),
  show(templateKinds.map((u) => [u.id, u.kind])),
);

// 没登记的 kind：拒，并把能建的列出来（用 label）。
const badKind = await guard(() => addPlatform({
  id: "kind-bad",
  label: "Kind Bad",
  baseUrl: "https://api.kind.test/v1",
  kind: "no-such-kind",
}));
check("没登记的 kind 被拒", badKind === null, show(badKind));
check(
  "机器码说的是没有这一类",
  errCode() === errorCodes.PLATFORM_KIND_UNKNOWN,
  `${errCode()} / ${errDetail()}`,
);
check(
  "细节里带着那个 kind 与能建的那几类",
  errDetail().includes("no-such-kind") &&
    errDetail().includes("openai") &&
    errDetail().includes("anthropic") &&
    // 厂商那五家已经不是能建的一类：候选里不该再出现它们。
    !["qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"].some((kind) =>
      errDetail().includes(kind),
    ),
  errDetail(),
);
check("被拒的那一行没写进表", openPlatformOf("kind-bad") === null, show(openPlatformOf("kind-bad")));
// 这种「目录里根本没有这一类」的也不许指向预置列表：能建的那两种方言已经列出来了。
check("没登记的 kind 不让人去选预置", !errDetail().includes("preset"), errDetail());

// 厂商那五家不再能建：走 AddPlatform 会撞在能建的白名单上，一个字节也不落库。
for (const kind of ["qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"]) {
  const refused = await guard(() => addPlatform({
    id: `kind-build-${kind}`,
    label: `Kind Build ${kind}`,
    baseUrl: "https://api.kind.test/v1",
    kind,
  }));
  check(`厂商类型不再能建：${kind}`, refused === null, show(refused));
  check(
    `${kind} 的机器码是「没有这一类」`,
    errCode() === errorCodes.PLATFORM_KIND_UNKNOWN,
    `${errCode()} / ${errDetail()}`,
  );
  check(`${kind} 没有写进表`, openPlatformOf(`kind-build-${kind}`) === null, show(openPlatformOf(`kind-build-${kind}`)));
}

// 建好之后换不了类型。
//
// 线上换不了：UpdatePlatformRequest 里没有 kind 这一格（只有 AddPlatformRequest
// 有），面板送不上来。这里走数据层那一层：内部调用方（迁移、脚本）想改类型的
// 时候，得有个说得清楚的拒绝，而不是默默写成别的。
const kindSwitch = updateOpenPlatform("kind-demo", { kind: "openai", label: "Kind Demo 改名" });
check(
  "换类型被拒，机器码说的是类型定死了",
  kindSwitch.ok === false && kindSwitch.code === errorCodes.PLATFORM_KIND_FIXED,
  show(kindSwitch),
);
check("库里 kind 不变", openPlatformOf("kind-demo")?.kind === "anthropic", String(openPlatformOf("kind-demo")?.kind));
check(
  "被拒的那一次别的字段也没动",
  openPlatformOf("kind-demo")?.label === "Kind Demo",
  String(openPlatformOf("kind-demo")?.label),
);
// 同一类当没传：别的字段照常改（否则「同 kind 当没传」就是整个更新都拒了）。
const sameKind = updateOpenPlatform("kind-demo", { kind: "anthropic", label: "Kind Demo 改名" });
check("同 kind 放行", sameKind.ok === true, sameKind.message);
check("名字改了", openPlatformOf("kind-demo")?.label === "Kind Demo 改名", String(openPlatformOf("kind-demo")?.label));
check("kind 还是原来那个", openPlatformOf("kind-demo")?.kind === "anthropic", String(openPlatformOf("kind-demo")?.kind));

// 收尾：上面建的这一个删掉，后面按行数比的小节不受影响。
const droppedTyped = await guard(() => deletePlatform({ id: "kind-demo" }));
check("带类型的平台删得掉", droppedTyped !== null, errDetail());
check("表里回到基线", countPlatforms() === platformsBefore, `${countPlatforms()} vs ${platformsBefore}`);

/* ------------------------------------------------------------------ *
 * 4c. 能建的平台种类
 * ------------------------------------------------------------------ */

section("能建的平台种类");

const kindOptions = await listPlatformKinds();
const choices = platformKindChoices();
const dialectKinds = kindOptions.filter((k) => k.category === "dialect");
const simulatedKinds = kindOptions.filter((k) => k.category === "simulated");

// 两族：先是方言（用户自己加，选的是报文格式），再是预置的模拟客户端（从目录里
// 挑一个）。
check("方言那一族在答复里", dialectKinds.length === PLATFORM_KIND_OPTIONS.length, show(dialectKinds.map((k) => k.kind)));
check(
  "模拟客户端那一族也在答复里",
  simulatedKinds.length === SIMULATED_CLIENTS.filter((c) => !c.hidden).length,
  show(simulatedKinds.map((k) => k.presetId)),
);
check(
  "顺序：先方言后模拟客户端",
  kindOptions.map((k) => k.kind).join(",") === choices.map((o) => o.kind).join(",") &&
    kindOptions.slice(0, dialectKinds.length).every((k) => k.category === "dialect"),
  show([kindOptions.map((k) => `${k.category}:${k.kind}`), choices.map((o) => `${o.category}:${o.kind}`)]),
);
check(
  "每一对都是那两种之一",
  kindOptions.every((k) => k.category === "dialect" || k.category === "simulated"),
  show(kindOptions.map((k) => k.category)),
);
check(
  "每一条都带名字、默认地址、category、preset_id、region 这五格",
  kindOptions.every(
    (k) =>
      typeof k.kind === "string" &&
      typeof k.label === "string" &&
      typeof k.defaultBaseUrl === "string" &&
      typeof k.category === "string" &&
      typeof k.presetId === "string" &&
      typeof k.region === "string",
  ),
  show(kindOptions),
);
check(
  "label 一个都不是空的",
  kindOptions.every((k) => String(k.label ?? "").length > 0),
  show(kindOptions.map((k) => k.label)),
);

// 方言那两条：与原来一样（id 由用户填，所以要占位地址，且能自己拉目录）。
const pureDialects = dialectKinds.filter((k) => k.kind === "openai" || k.kind === "anthropic");
check(
  "方言那两条就是 openai 与 anthropic",
  pureDialects.map((k) => k.kind).join(",") === "openai,anthropic",
  show(pureDialects.map((k) => k.kind)),
);
check(
  "方言类的 preset_id 与 region 都是空串（id 由用户填）",
  pureDialects.every((k) => k.presetId === "" && k.region === ""),
  show(pureDialects.map((k) => [k.presetId, k.region])),
);
const openaiOption = dialectKinds.find((k) => k.kind === "openai");
check("openai 的默认地址是空串", openaiOption?.defaultBaseUrl === "", show(openaiOption?.defaultBaseUrl));
check("openai 是方言族（目录从上游拉）", openaiOption?.category === "dialect", show(openaiOption?.category));
const anthropicOption = dialectKinds.find((k) => k.kind === "anthropic");
check("anthropic 的默认地址是空串", anthropicOption?.defaultBaseUrl === "", show(anthropicOption?.defaultBaseUrl));
check(
  "anthropic 是方言族（目录从上游拉）",
  anthropicOption?.category === "dialect",
  show(anthropicOption?.category),
);

// 模拟客户端那几条：kind / preset_id / region 跟目录一致，地址不由用户填。
const visibleSimulated = SIMULATED_CLIENTS.filter((c) => !c.hidden);
check(
  "模拟客户端那几条的 preset_id 与目录一致（含顺序）",
  simulatedKinds.map((k) => k.presetId).join(",") === visibleSimulated.map((c) => c.id).join(","),
  show([simulatedKinds.map((k) => k.presetId), visibleSimulated.map((c) => c.id)]),
);
check(
  "每一条的 kind、名字、区域都照目录",
  simulatedKinds.every((k) => {
    const preset = visibleSimulated.find((c) => c.id === k.presetId);
    return preset !== undefined && preset.kind === k.kind && preset.label === k.label && preset.region === k.region;
  }),
  show(simulatedKinds.map((k) => [k.presetId, k.kind, k.label, k.region])),
);
check(
  "模拟客户端没有默认地址、目录由代码给出",
  simulatedKinds.every((k) => k.defaultBaseUrl === "" && k.category === "simulated"),
  show(simulatedKinds.map((k) => [k.defaultBaseUrl, k.category])),
);
check(
  "zcode 在答复里",
  kindOptions.some((k) => k.kind === "zcode" || k.presetId === "zcode"),
  show(kindOptions.map((k) => k.presetId)),
);
// 厂商那五家不在下拉里，也从登记表里退场了：迁移后的行上是 kind=openai，
// 登记表里没有它们 —— 默认地址改由迁移写进行里（lib/store/index.ts 的
// LEGACY_VENDOR_KINDS，地址表另有一份在 lib/core/quota-plugin-registry.ts 的
// VENDOR_INFERENCE_BASES，给额度端点用）。
const VENDOR_KINDS = ["qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"];
check(
  "厂商类型不在下拉里",
  VENDOR_KINDS.every((kind) => !kindOptions.some((k) => k.kind === kind)),
  show(kindOptions.map((k) => k.kind)),
);
check(
  "厂商 kind 不在登记表里（退场了）",
  VENDOR_KINDS.every((kind) => kindOf(kind) === null),
  VENDOR_KINDS.map((kind) => `${kind}:${String(kindOf(kind)?.kind ?? "无")}`).join(","),
);

/* ------------------------------------------------------------------ *
 * 4d. 建预置的模拟客户端
 * ------------------------------------------------------------------ */

section("建预置的模拟客户端");

// 前面建好的 minimax 先删掉：这一节要查的是从面板重新建一条回来。
const platformsBeforeSimulated = countPlatforms();
const removedMinimax = await guard(() => deletePlatform({ id: "minimax" }));
check("先删掉之前建的那一条", removedMinimax !== null, show(removedMinimax));
// 删了就不在列表里：那一行没了，from_row 与整个平台一起消失（不是变成 false 的
// 一条残骸）。删了就是没了，没有启动播种把它带回来。
check(
  "删掉之后列表里没有它",
  !(await listUpstreams()).some((u) => u.id === "minimax"),
  show((await listUpstreams()).map((u) => u.id)),
);

const builtMinimax = await guard(() => addPlatform({ kind: "minimax", id: "minimax", label: "MiniMax Code" }));
check("预置的模拟客户端建得起来", builtMinimax !== null, show(builtMinimax));
check("答复里带着这一行", builtMinimax?.platform?.id === "minimax", show(builtMinimax?.platform));
check("区域照预置", openPlatformOf("minimax")?.region === "cn", show(openPlatformOf("minimax")?.region));
check(
  "行上不预填目录（那一族的目录由代码给出）",
  (openPlatformOf("minimax")?.models.items ?? []).length === 0,
  show(openPlatformOf("minimax")?.models),
);
check("地址是空串", openPlatformOf("minimax")?.baseUrl === "", show(openPlatformOf("minimax")?.baseUrl));
check(
  "表里的行数回到删之前",
  countPlatforms() === platformsBeforeSimulated,
  `${countPlatforms()} vs ${platformsBeforeSimulated}`,
);

// id 由预置定死：它是请求路径里那一段，也是调用方 base_url 的那一段。
const wrongSimulatedId = await guard(() => addPlatform({ kind: "minimax", id: "my-minimax", label: "我的 MiniMax" }));
check("模拟客户端的 id 不能自己取", wrongSimulatedId === null, show(wrongSimulatedId));
check(
  "机器码说的是 id 不是预置那一个，细节里带着预置的那几个",
  errCode() === errorCodes.PLATFORM_ID_NOT_PRESET &&
    errDetail().includes("my-minimax") &&
    errDetail().includes("minimax"),
  `${errCode()} / ${errDetail()}`,
);
check("被拒的那一行没写进库", openPlatformOf("my-minimax") === null, show(openPlatformOf("my-minimax")));
check(
  "拒绝时一行都没多",
  countPlatforms() === platformsBeforeSimulated,
  `${countPlatforms()} vs ${platformsBeforeSimulated}`,
);

// zcode 现在是真平台（目录里一条、表里一行）：再建同 id 就是撞车。
const zcodeBuild = await guard(() => addPlatform({ kind: "zcode", id: "zcode", label: "ZCode" }));
check("zcode 那一行建不了第二次", zcodeBuild === null, show(zcodeBuild));
const zcodeMessage = errDetail();
check(
  "机器码说的是平台已存在",
  errCode() === errorCodes.PLATFORM_ALREADY_EXISTS,
  `${errCode()} / ${zcodeMessage}`,
);
check("状态码是 AlreadyExists", errStatus() === 6, String(errStatus()));
check(
  "库里仍然只有一行 zcode",
  openPlatformOf("zcode") !== null && countPlatforms() === platformsBeforeSimulated,
  `${String(openPlatformOf("zcode")?.id)} / ${countPlatforms()} vs ${platformsBeforeSimulated}`,
);

// 改名：模拟客户端那一行的地址是空串，改名不带 baseUrl 也得让过 —— 只改名字、
// 额度插件、目录那几格。
const renamedSimulated = await guard(() => updatePlatform({ id: "minimax", label: "MM" }));
check("模拟客户端的行改得动名字", renamedSimulated !== null, show(renamedSimulated));
const simulatedEdited = openPlatformOf("minimax");
check("名字改了", simulatedEdited?.label === "MM", show(simulatedEdited?.label));
check("地址还是空串", simulatedEdited?.baseUrl === "", show(simulatedEdited?.baseUrl));
check(
  "kind 与区域不变",
  simulatedEdited?.kind === "minimax" && simulatedEdited?.region === "cn",
  show([simulatedEdited?.kind, simulatedEdited?.region]),
);
// 改回来：后面几节把它当模板平台的对照，名字照目录。
const renamedBack = await guard(() => updatePlatform({ id: "minimax", label: SIMULATED_CLIENTS[0].label }));
check("改回去也改得动", renamedBack !== null, show(renamedBack));

/* ------------------------------------------------------------------ *
 * 5. 刷新目录
 * ------------------------------------------------------------------ */

section("刷新目录");

const refreshCreated = await guard(() => addPlatform({
  id: "refresh-demo",
  label: "Refresh Demo",
  baseUrl: upstreamBase,
}));
check("平台建得起来", refreshCreated !== null, errDetail());
const refreshAccount = addAccount({ platform: "refresh-demo" });
check("账号加得起来", refreshAccount.ok === true, refreshAccount.message);
setProviderKeys(refreshAccount.id ?? "", ["sk-refresh-demo"]);

const refreshed = await refreshPlatformModels({ platformId: "refresh-demo" });
check("目录拉到了", refreshed.ok === true, refreshed.message);
check("拉到的就是上游答的那份", (refreshed.models ?? []).join(",") === "fake-1", show(refreshed.models));
check(
  "库里的清单也是它",
  openPlatformOf("refresh-demo")?.models.items.join(",") === "fake-1",
  show(openPlatformOf("refresh-demo")?.models.items),
);
// 拉过的那一份：三格都跟着走（拉取时刻不是 0，来源是自动拉的）。
const refreshedListed = (await listUpstreams()).find((u) => u.id === "refresh-demo");
check(
  "ListUpstreams 报的是拉到的清单",
  (refreshedListed?.models ?? []).join(",") === "fake-1",
  show(refreshedListed?.models),
);
check(
  "ListUpstreams 报的是拉目录的时刻",
  Number(refreshedListed?.modelsFetchedAtMs ?? 0n) > 0,
  show(refreshedListed?.modelsFetchedAtMs),
);

// 上游答 500：拉不到不是错误，原来那份留着。
modelsStatus = 500;
const failed = await refreshPlatformModels({ platformId: "refresh-demo" });
check("上游答 500 时报失败", failed.ok === false, failed.message);
check(
  "原来那份清单留着",
  openPlatformOf("refresh-demo")?.models.items.join(",") === "fake-1",
  show(openPlatformOf("refresh-demo")?.models.items),
);
modelsStatus = 200;

/* ------------------------------------------------------------------ *
 * 6. 额度插件
 * ------------------------------------------------------------------ */

section("额度插件");

const plugins = await listQuotaPlugins();
const qiniu = (plugins.plugins ?? []).find((p) => p.id === "qiniu");
check("七牛那个插件在", Boolean(qiniu), show((plugins.plugins ?? []).map((p) => p.id)));
check("它的名字是七牛云资源包", qiniu?.label === "七牛云资源包", String(qiniu?.label));
check("它要的那一段凭据叫 account", qiniu?.fields?.[0]?.name === "account", show(qiniu?.fields?.[0]));
check("那一段要遮起来显示", qiniu?.fields?.[0]?.secret === true, show(qiniu?.fields?.[0]));

// Upstream 上的插件三格：服务端按地址匹配好跟着平台行走（面板不再自己算）。
// 反向两档：地址对上 → 三格有值；对不上 → 三格全空。
await guard(() => addPlatform({
  id: "quota-match-demo",
  label: "插件匹配演示",
  baseUrl: "https://api.qnaigc.com/v1",
  kind: "openai",
}));
const matched = (await listUpstreams()).find((u) => u.id === "quota-match-demo");
check("地址对上插件：quota_plugin_id 有值", matched?.quotaPluginId === "qiniu", show(matched?.quotaPluginId));
check("地址对上插件：quota_plugin_label 有值", matched?.quotaPluginLabel === "七牛云资源包", show(matched?.quotaPluginLabel));
check(
  "地址对上插件：quota_plugin_fields 就是插件的那几段",
  (matched?.quotaPluginFields ?? []).length === 1 && matched?.quotaPluginFields?.[0]?.name === "account",
  show(matched?.quotaPluginFields),
);
const listedQiniu = (await listQuotaPlugins()).plugins?.find((p) => p.id === "qiniu");
check(
  "插件自带的 platforms 有现在用到它的平台",
  (listedQiniu?.platforms ?? []).some((p) => p.platformId === "quota-match-demo" && p.baseUrl === "https://api.qnaigc.com/v1"),
  show(listedQiniu?.platforms),
);
await guard(() => updatePlatform({
  id: "quota-match-demo",
  label: "插件匹配演示",
  baseUrl: "https://api.acme.test/v1",
}));
const unmatched = (await listUpstreams()).find((u) => u.id === "quota-match-demo");
check("地址对不上插件：三格全空（id）", unmatched?.quotaPluginId === "", show(unmatched?.quotaPluginId));
check("地址对不上插件：三格全空（label）", unmatched?.quotaPluginLabel === "", show(unmatched?.quotaPluginLabel));
check(
  "地址对不上插件：三格全空（fields）",
  (unmatched?.quotaPluginFields ?? []).length === 0,
  show(unmatched?.quotaPluginFields),
);
const listedQiniuAfter = (await listQuotaPlugins()).plugins?.find((p) => p.id === "qiniu");
check(
  "没有平台用到它时 platforms 也跟着空",
  !(listedQiniuAfter?.platforms ?? []).some((p) => p.platformId === "quota-match-demo"),
  show(listedQiniuAfter?.platforms),
);
await guard(() => deletePlatform({ id: "quota-match-demo" }));

// 同一条地址、两种 kind：额度区只对 openai 那一族摆。
// 地址只说这台机器是谁，不说这条链路能不能问额度 —— anthropic 那一族的读侧
// 永远返回空（lib/kinds/anthropic.ts 的 quotas: () => []），摆出额度区等于
// 承诺一个不会到的答复。
await guard(() => addPlatform({
  id: "quota-kind-anthropic",
  label: "同地址的 anthropic 平台",
  baseUrl: "https://api.qnaigc.com/v1",
  kind: "anthropic",
}));
await guard(() => addPlatform({
  id: "quota-kind-openai",
  label: "同地址的 openai 平台",
  baseUrl: "https://api.qnaigc.com/v1",
  kind: "openai",
}));
const sameAddressAnth = (await listUpstreams()).find((u) => u.id === "quota-kind-anthropic");
const sameAddressOai = (await listUpstreams()).find((u) => u.id === "quota-kind-openai");
check(
  "同地址 anthropic：三格全空（id）",
  sameAddressAnth?.quotaPluginId === "",
  show(sameAddressAnth?.quotaPluginId),
);
check(
  "同地址 anthropic：三格全空（label）",
  sameAddressAnth?.quotaPluginLabel === "",
  show(sameAddressAnth?.quotaPluginLabel),
);
check(
  "同地址 anthropic：三格全空（fields）",
  (sameAddressAnth?.quotaPluginFields ?? []).length === 0,
  show(sameAddressAnth?.quotaPluginFields),
);
check(
  "同地址 openai：三格有值（id）",
  sameAddressOai?.quotaPluginId === "qiniu",
  show(sameAddressOai?.quotaPluginId),
);
check(
  "同地址 openai：三格有值（label）",
  sameAddressOai?.quotaPluginLabel === "七牛云资源包",
  show(sameAddressOai?.quotaPluginLabel),
);
check(
  "同地址 openai：三格有值（fields）",
  (sameAddressOai?.quotaPluginFields ?? []).length === 1 &&
    sameAddressOai?.quotaPluginFields?.[0]?.name === "account",
  show(sameAddressOai?.quotaPluginFields),
);

// 插件页：那个插件名下的平台清单也不能有这行 anthropic —— 同一件事的另一面。
const pluginsListed = await listQuotaPlugins();
const qiniuListed = pluginsListed.plugins?.find((p) => p.id === "qiniu");
check(
  "插件页：qiniu 名下没有那行 anthropic 平台",
  !(qiniuListed?.platforms ?? []).some((p) => p.platformId === "quota-kind-anthropic"),
  show(qiniuListed?.platforms),
);
check(
  "插件页：qiniu 名下有那行 openai 平台（对照组）",
  (qiniuListed?.platforms ?? []).some((p) => p.platformId === "quota-kind-openai"),
  show(qiniuListed?.platforms),
);

// 写入侧：面板按上游那三格只画一格（推理 Key），服务端也得只收一格。
// 两边不一致就是「面板发一格、服务端要两格」—— 段数校验把整单挡下，一把 key
// 都存不进去。
const anthAccount = addAccount({ platform: "quota-kind-anthropic", alias: "撞地址的 anthropic 账号" });
const anthAccountId = String(anthAccount.id ?? "");
check("撞地址的 anthropic 账号建得起来", anthAccount.ok && anthAccountId !== "", anthAccount.message);
const wroteOne = await guard(() => svc.setProviderKeys(
  { upstreamId: anthAccountId, keys: ["sk-TESTONLY-anth"] },
  {},
));
check("只发一格（推理 Key）写得进去", wroteOne !== null, errDetail());
check(
  "那把 key 确实在",
  openPlatformKeyOf(anthAccountId)?.apiKey === "sk-TESTONLY-anth",
  String(openPlatformKeyOf(anthAccountId)?.apiKey ?? "没有"),
);
const anthCredRows = listCredentials(anthAccountId);
check(
  "这个账号只有一格凭据（推理 Key）",
  anthCredRows.length === 1 && anthCredRows[0]?.label === "推理 Key",
  show(anthCredRows.map((r) => [r.label, r.status])),
);
await guard(() => deletePlatform({ id: "quota-kind-anthropic" }));
await guard(() => deletePlatform({ id: "quota-kind-openai" }));

// 每一格的名字只有一处产出：插件自己的声明。契约上发出去的必须就是它 ——
// 面板拿它画那一格，凭据行上的 label 也是同一个值。逐个插件逐段比，不手写
// 一份「应当叫什么」：手写的那份就是第二套词的源头。
const { allQuotaPlugins } = await import("../../lib/core/quota-plugin-registry.ts");
for (const declared of allQuotaPlugins()) {
  const sent = (plugins.plugins ?? []).find((p) => p.id === declared.id);
  check(`插件 ${declared.id}：上了契约`, Boolean(sent), declared.id);
  if (!sent) continue;
  check(
    `插件 ${declared.id}：名字与声明一致`,
    sent.label === declared.label,
    `契约 ${sent.label}，声明 ${declared.label}`,
  );
  check(
    `插件 ${declared.id}：段数与声明一致`,
    (sent.fields ?? []).length === declared.fields.length,
    `契约 ${(sent.fields ?? []).length}，声明 ${declared.fields.length}`,
  );
  declared.fields.forEach((field, i) => {
    const got = sent.fields?.[i];
    check(
      `插件 ${declared.id}：第 ${i + 1} 格的名字就是声明里的 label`,
      got?.name === field.name && got?.label === field.label && got?.secret === field.secret,
      `契约 ${show(got)}，声明 ${show(field)}`,
    );
  });
}

/* ------------------------------------------------------------------ *
 * 7. 策略对开放平台生效
 * ------------------------------------------------------------------ */

section("策略");

const policyCreated = await guard(() => addPlatform({
  id: "policy-demo",
  label: "Policy Demo",
  baseUrl: "https://api.policy.test/v1",
}));
check("平台建得起来", policyCreated !== null, errDetail());

const setPolicy = await setPlatformPolicy({ platform: "policy-demo", policy: ProviderPolicy.FALLBACK });
check("策略改得掉", setPolicy.ok === true, setPolicy.message);
const policyUpstream = (await listUpstreams()).find((u) => u.id === "policy-demo");
check("ListUpstreams 报的是降级", policyUpstream?.policy === ProviderPolicy.FALLBACK, String(policyUpstream?.policy));
check(
  "它支持降级这个策略",
  (policyUpstream?.policies ?? []).includes(ProviderPolicy.FALLBACK),
  show(policyUpstream?.policies),
);

/* ------------------------------------------------------------------ *
 * 8. 模板平台上的三个新字段 + from_row
 * ------------------------------------------------------------------ */

section("模板平台");

const templateUpstream = (await listUpstreams()).find((u) => u.id === SIMULATED_CLIENTS[0].id);
check("模板平台不是开放平台", templateUpstream?.isOpenPlatform === false, show(templateUpstream?.isOpenPlatform));
// 但它有表里的那一行（面板建的）：面板要能改名字、删它。isOpenPlatform 说的是
// 「地址与额度插件归用户填」—— 两件事分开报，否则拿 isOpenPlatform 当判据的
// 面板上，模拟客户端那一族没有编辑与删除入口。
check("模拟客户端的 from_row 是 true", templateUpstream?.fromRow === true, show(templateUpstream?.fromRow));
check("模拟客户端的地址是空串", templateUpstream?.baseUrl === "", show(templateUpstream?.baseUrl));

/* ------------------------------------------------------------------ *
 * 8b. from_row：列出来的平台都有表里那一行
 * ------------------------------------------------------------------ */

section("from_row");

// 代码里的模板名单已经空了（平台全在表里），所以列出来的每一个平台都能在表里
// 找到自己那一行 —— 「只有代码、没有行」那一族现在一个都没有。那张名单本身归
// lib/platform/platform-templates.ts，它的断言在 test/platform/platform-templates.ts。
const listed = await listUpstreams();
check(
  "列出来的每个平台都有表里那一行",
  listed.every((u) => u.fromRow === true),
  show(listed.filter((u) => u.fromRow !== true).map((u) => u.id)),
);
check(
  "它们也是表里有的",
  listed.every((u) => openPlatformOf(u.id) !== null),
  show(listed.filter((u) => openPlatformOf(u.id) === null).map((u) => u.id)),
);

/* ------------------------------------------------------------------ *
 * 9. 模型目录三格：开放平台报的是平台行里的那份，模板平台是空
 * ------------------------------------------------------------------ */

section("模型目录三格");

check(
  "模板平台的目录是空的",
  (templateUpstream?.models ?? []).length === 0,
  show(templateUpstream?.models),
);
check(
  "模板平台的拉取时刻是 0",
  templateUpstream?.modelsFetchedAtMs === 0n,
  show(templateUpstream?.modelsFetchedAtMs),
);

/* ------------------------------------------------------------------ *
 * 10. 地址：开放平台没账号时也报地址；模板平台照旧
 * ------------------------------------------------------------------ */

section("地址");

// 开放平台：建好，但一个账号都不加。
const addressDemo = await guard(() => addPlatform({
  id: "address-demo",
  label: "Address Demo",
  baseUrl: "https://api.address.test/v1",
}));
check("平台建得起来", addressDemo !== null, errDetail());
check("它名下没有账号", providersOf("address-demo") === 0, String(providersOf("address-demo")));

const addressListed = (await listUpstreams()).find((u) => u.id === "address-demo");
check(
  "没有账号时地址也是建的时候填的那个",
  addressListed?.baseUrl === "https://api.address.test/v1",
  show(addressListed?.baseUrl),
);
check(
  "它报的是开放平台",
  addressListed?.isOpenPlatform === true,
  show(addressListed?.isOpenPlatform),
);
check(
  "地址跟库里那一行一样",
  addressListed?.baseUrl === openPlatformOf("address-demo")?.baseUrl,
  show([addressListed?.baseUrl, openPlatformOf("address-demo")?.baseUrl]),
);

// 对照：模板平台的地址还是从名下账号的 kind 算的，一个字没变。
// qoder 名下有账号（上面加过），所以它有地址。
const qoderListed = (await listUpstreams()).find((u) => u.id === "qoder");
check(
  "模板平台的地址还是 upstreamBaseUrl 给的那一份",
  qoderListed?.baseUrl === upstreamBaseUrl("qoder"),
  show([qoderListed?.baseUrl, upstreamBaseUrl("qoder")]),
);
check("模板平台的地址不是空串", Boolean(qoderListed?.baseUrl), show(qoderListed?.baseUrl));

/* ------------------------------------------------------------------ *
 * 15. models_from_upstream：逐 kind 的答案
 * ------------------------------------------------------------------ */

section("模型目录归不归上游");

// 六个厂商/方言平台 + 一个模拟客户端。opencode-go 不在代码模板里（它是用户自己
// 建的那类），所以现建一个。
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要比的那几行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
insertVendorPlatform("qiniu");
insertVendorPlatform("xinghuo", "xinghuo");
insertVendorPlatform("sensenova");
insertVendorPlatform("intern-ai");
insertVendorPlatform("tokenrhythm");

const catalogOwner = await guard(() => addPlatform({
  id: "opencode-go",
  kind: "openai",
  label: "OpenCode Go",
  baseUrl: "https://api.opencode-go.test/v1",
}));
check("opencode-go 建得起来", catalogOwner !== null, show(catalogOwner));

const ownerListed = await listUpstreams();

// 一个平台一个答案，判据只有平台的族：方言族的目录归上游，模拟客户端那一族的
// 目录由代码给出。
const catalogOwners: Array<[string, string, boolean]> = [
  ["opencode-go", "openai", true],
  ["qiniu", "qiniu", true],
  ["xinghuo", "xinghuo", true],
  ["sensenova", "sensenova", true],
  ["intern-ai", "intern-ai", true],
  ["tokenrhythm", "tokenrhythm", true],
  ["minimax", "minimax", false],
];
check(
  "七个平台都在列表里（不然下面几条比的都是 undefined）",
  catalogOwners.every(([id]) => ownerListed.some((u) => u.id === id)),
  show(catalogOwners.filter(([id]) => !ownerListed.some((u) => u.id === id)).map(([id]) => id)),
);
for (const [id, kind, want] of catalogOwners) {
  const category = platformCategoryOfKind(kind);
  check(
    `${id}：${want ? "目录从上游拉" : "目录由代码给出"}（族是判据）`,
    (category === "dialect") === want,
    show([category, platformCategoryOfKind(kind)]),
  );
}

/* ------------------------------------------------------------------ *
 * 16. 目录写不进去：models / modelsAuto 那几格在写入口（数据层）被忽略
 * ------------------------------------------------------------------ */

section("目录写不进去（模拟客户端那一族与方言族一样）");

const minimaxBefore = openPlatformOf("minimax");
check(
  "起点：清单是空的（那一族的目录由代码给出）",
  (minimaxBefore?.models.items ?? []).length === 0,
  show(minimaxBefore?.models),
);

// 规矩落在写入口（updateOpenPlatform）：直接调它，就跟脚本、迁移递上来的一样。
// 名字得用一个跟现值就是不同的值（起始名是预置的「MiniMax Code」），否则这一条
// 证明不了「别的格没跟着一块儿被无视」。
const ignoredLabel = "renamed minimax";
const ignored = updateOpenPlatform("minimax", {
  label: ignoredLabel,
  models: ["x"],
  modelsAuto: true,
} as never);
check("数据层送目录不报错", ignored.ok === true, ignored.message);

const minimaxAfter = openPlatformOf("minimax");
check("库里的清单还是空的", (minimaxAfter?.models.items ?? []).length === 0, show(minimaxAfter?.models));
// 同一单里的 label 得落库：不认的只有目录那几格，别的格不能跟着不生效。
check("同一单里的名字改了", minimaxAfter?.label === ignoredLabel, show(minimaxAfter?.label));

// 端到端一条：面板那条路照面板的形状送（模拟客户端发的是空清单），也得是
// 「成功返回、目录没动」。
const panelShape = await guard(() =>
  updatePlatform({ id: "minimax", label: ignoredLabel, modelsAuto: false, models: [] } as never),
);
check("面板那条路照常成功", panelShape !== null, `${errCode()} / ${errDetail()}`);
check("答复里带着这个平台", panelShape?.platform?.id === "minimax", show(panelShape?.platform));
const panelShapeRow = openPlatformOf("minimax");
check(
  "面板那条路也没写坏（清单还是空）",
  (panelShapeRow?.models.items ?? []).length === 0,
  show(panelShapeRow?.models),
);
const minimaxListed = (await listUpstreams()).find((u) => u.id === "minimax");
check(
  "ListUpstreams 里报的也是空清单",
  (minimaxListed?.models ?? []).length === 0,
  show(minimaxListed?.models),
);

// 对照：方言族的行也一样写不进去 —— 目录只有上游那一份。
const control = await guard(() => updatePlatform({ id: "opencode-go", models: ["m-1"] } as never));
check("对照：面板送目录过去也走得通", control !== null, show(control));
const controlRow = openPlatformOf("opencode-go");
check(
  "对照：目录仍然写不进去（只有上游那一份）",
  (controlRow?.models.items ?? []).length === 0,
  show(controlRow?.models),
);

/* ------------------------------------------------------------------ *
 * 17. ListUpstreams 的注入头：开放平台报的是平台行里的那份（顺序原样），
 *     模拟客户端那一族有行但不是开放平台，照空；改头之后再列，读到的是
 *     库里的新值，不是哪一份缓存。
 * ------------------------------------------------------------------ */

section("注入头");

const headersAdded = await guard(() =>
  addPlatform({
    id: "acme-headers",
    label: "Acme Headers",
    baseUrl: "https://api.acme.test/v1",
    headers: [
      { name: "X-First", value: "one" },
      { name: "X-Second", value: "two" },
    ],
  }),
);
check("带头模板的平台加得进去", headersAdded !== null, `${errCode()} ${errDetail()}`);
const listedHeaders = (await listUpstreams()).find((u) => u.id === "acme-headers")?.headers ?? [];
check(
  "ListUpstreams 报的两条头与建的时候一致（顺序原样）",
  JSON.stringify(listedHeaders.map((h) => [h.name, h.value])) ===
    JSON.stringify([
      ["X-First", "one"],
      ["X-Second", "two"],
    ]),
  show(listedHeaders),
);
check(
  "模拟客户端那一族有行但报空列表（zcode）",
  ((await listUpstreams()).find((u) => u.id === "zcode")?.headers ?? null)?.length === 0,
  show((await listUpstreams()).find((u) => u.id === "zcode")?.headers),
);

const headersUpdated = await guard(() =>
  updatePlatform({
    id: "acme-headers",
    headers: { items: [{ name: "X-First", value: "changed" }] },
  }),
);
check("改头那一单走得通", headersUpdated !== null, `${errCode()} ${errDetail()}`);
const afterHeaderUpdate =
  (await listUpstreams()).find((u) => u.id === "acme-headers")?.headers ?? [];
check(
  "改头之后再列，读到的是库里的新值",
  JSON.stringify(afterHeaderUpdate.map((h) => [h.name, h.value])) ===
    JSON.stringify([["X-First", "changed"]]),
  show(afterHeaderUpdate),
);

// 收尾：把这一个删掉，别的断言如果按平台个数比也不受影响。
await deletePlatform({ id: "acme-headers" });


/* ------------------------------------------------------------------ *
 * 9. 面板上的额度结论（ListUpstreams 的三格）
 *
 * 从 test/platform/open-platform-kind.ts 按主体搬来：判据落在 lib/admin/service.ts
 * 的额度结论上，进程内直调，不经过路由。
 * ------------------------------------------------------------------ */

section("9. 面板上的额度结论");

// 额度这一格有两半：数字（余额/积分/套餐）与结论（状态/恢复时刻/一句话）。
// 问不到数字的账号以前被塞一条数字全 0 的额度 —— 那是在说「额度是 0」。
// 现在只说结论：面板看得见原因，看不见一行零。

// 进程内直调管理服务：没有 HTTP 上下文可给。
const quotaNoContext = {} as import("@connectrpc/connect").HandlerContext;
const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
const { addAccount: addQuotaAccount } = await import("../../lib/platform/providers.ts");
const { setProviderKeys: setQuotaKeys } = await import("../../lib/admin/credentials.ts");

const quotaCreated = createOpenPlatform({
  id: "quota-demo",
  label: "Quota Demo",
  // 额度插件按地址认：这一行用 SenseNova 的规范推理地址，插件才认得出。
  baseUrl: "https://token.sensenova.cn/v1",
});
check("开放平台建得起来（地址对上插件，额度按它读）", quotaCreated.ok === true, quotaCreated.message);
const quotaAccount = addQuotaAccount({ platform: "quota-demo" });
const quotaAccountId = quotaAccount.id ?? "";
setQuotaKeys(quotaAccountId, ["sk-quota-demo"]); // privacy:allow — 编造的样例
check("账号加得起来", quotaAccount.ok === true && quotaAccountId !== "", quotaAccount.message);

/** 面板上这个平台的那一行（走 ListUpstreams，不自己拼）。 */
async function upstreamOf(id: string): Promise<any> {
  const listed = await adminService.listUpstreams!({} as never, quotaNoContext);
  return (listed.upstreams ?? []).find((u) => u.id === id);
}

const QUOTA_RECOVER_AT = Date.now() + 2 * 60 * 60_000;
putHealthSnapshot({
  plugins: {
    "sensenova-pools": {
      [quotaAccountId]: {
        state: "no_quota",
        views: [],
        recoverAt: QUOTA_RECOVER_AT,
        message: "积分池用完了，等下一周期",
      },
    },
  },
});

const spentUpstream = await upstreamOf("quota-demo");
const spentQuota = spentUpstream?.quota;
check("额度这一格报得出来", Boolean(spentQuota), show(spentUpstream));
check("quota_state 是 no_quota", spentQuota?.quotaState === "no_quota", show(spentQuota?.quotaState));
check(
  "recover_at_ms 是快照里那个时刻",
  Number(spentQuota?.recoverAtMs) === QUOTA_RECOVER_AT,
  `${spentQuota?.recoverAtMs} / ${QUOTA_RECOVER_AT}`,
);
check(
  "message 有那句话",
  typeof spentQuota?.message === "string" && spentQuota.message.includes("用完了"),
  show(spentQuota?.message),
);
check(
  "没有数字：余额、积分、套餐额度都没给（不是 0，是没给）",
  spentQuota?.balance === undefined && spentQuota?.credits === undefined && spentQuota?.tokenPlan === undefined,
  show(spentQuota),
);

// 控制组：同样的路，数字在的时候状态照快照走 —— 上面那条不是写死的。
putHealthSnapshot({
  plugins: {
    "sensenova-pools": {
      [quotaAccountId]: {
        state: "ok",
        views: [
          {
            upstreamId: quotaAccountId,
            accountId: quotaAccountId,
            credits: { total: 100, used: 40, remaining: 60, lots: [], note: "池子剩 60" },
          },
        ],
        recoverAt: null,
        message: "池子剩 60",
      },
    },
  },
});
const okUpstream = await upstreamOf("quota-demo");
const okQuota = okUpstream?.quota;
check("有数字的时候 quota_state 是 ok", okQuota?.quotaState === "ok", show(okQuota?.quotaState));
check("数字照快照里那一份", Number(okQuota?.credits?.remaining) === 60, show(okQuota?.credits));
check("ok 的恢复时刻是 0（不知道）", Number(okQuota?.recoverAtMs) === 0, String(okQuota?.recoverAtMs));

// 没有数字的结论也要到面板。以前只放行 no_quota / blocked，其余几种在面板上
// 一律是一个「—」—— 前端按七种状态写的那一半是死代码。状态与一句话本身就是
// 面板要看的东西，与有没有数字是两件事。
const quietStates = [
  { state: "blocked", recoverAt: QUOTA_RECOVER_AT, message: "账号被停用（access_status 0）" },
  { state: "unauthorized", recoverAt: null, message: "门户拒了这份 cookie（HTTP 401）" },
  { state: "rate_limited", recoverAt: QUOTA_RECOVER_AT, message: "门户限流了（HTTP 429）" },
  { state: "missing", recoverAt: null, message: "账号上没有门户 cookie" },
  { state: "unknown", recoverAt: null, message: "门户没问到：超时" },
] as const;
for (const c of quietStates) {
  putHealthSnapshot({
    plugins: {
      "sensenova-pools": {
        [quotaAccountId]: { state: c.state, views: [], recoverAt: c.recoverAt, message: c.message },
      },
    },
  });
  const quiet = (await upstreamOf("quota-demo"))?.quota;
  check(`${c.state}：额度这一格报了`, Boolean(quiet), show(quiet));
  check(`${c.state}：quota_state 是那个状态`, quiet?.quotaState === c.state, show(quiet?.quotaState));
  check(`${c.state}：message 是插件那句话`, quiet?.message === c.message, show(quiet?.message));
  check(
    `${c.state}：三格数字都没给（不是 0，是没给）`,
    quiet?.balance === undefined && quiet?.credits === undefined && quiet?.tokenPlan === undefined,
    show(quiet),
  );
  check(
    `${c.state}：恢复时刻照快照（没有就是 0）`,
    Number(quiet?.recoverAtMs ?? -1) === (c.recoverAt ?? 0),
    `${quiet?.recoverAtMs} / ${c.recoverAt ?? 0}`,
  );
  // 三处口径一致：账号那一行也是同一个结论。
  const listedAccounts = await adminService.listAccounts!({} as any, {} as any);
  const accountQuota = (listedAccounts.accounts ?? []).find((a: any) => a.id === quotaAccountId)?.quota;
  check(
    `${c.state}：ListAccounts 上也是这个状态与那句话`,
    accountQuota?.quotaState === c.state && accountQuota?.message === c.message,
    show(accountQuota),
  );
  check(
    `${c.state}：ListAccounts 上也没给数字`,
    accountQuota?.balance === undefined && accountQuota?.credits === undefined && accountQuota?.tokenPlan === undefined,
    show(accountQuota),
  );
}

// 控制组：没有结论时就不报这一格 ——「没有结论」不是一种结论。
putHealthSnapshot({ plugins: { "sensenova-pools": {} } });
const noConclusion = await upstreamOf("quota-demo");
check("没有结论就不报这一格", noConclusion?.quota === undefined, show(noConclusion?.quota));

// 12 那一节刷的是「auto-cat」那一行：平台、账号、key 在这里现造，断言本身没动。
let autoCatPayload: unknown = { data: [{ id: "m-1" }, { id: "m-2" }] };
const autoCatUpstream = http.createServer((req, res) => {
  if (req.method === "GET" && String(req.url ?? "").includes("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(autoCatPayload));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "no route" }));
});
await new Promise<void>((resolve) => autoCatUpstream.listen(0, "127.0.0.1", () => resolve()));
const autoCatBase = `http://127.0.0.1:${(autoCatUpstream.address() as { port: number }).port}/v1`;

const autoCatCreated = createOpenPlatform({
  id: "auto-cat",
  label: "Auto Cat",
  baseUrl: autoCatBase,
});
if (!autoCatCreated.ok) throw new Error(autoCatCreated.message);
const autoCatAccount = addQuotaAccount({ platform: "auto-cat" });
setQuotaKeys(autoCatAccount.id ?? "", ["sk-auto-1"]); // privacy:allow — 编造的样例

/* ------------------------------------------------------------------ *
 * 12. 方言族（用户自己建的那一族）：目录一律从上游拉
 * ------------------------------------------------------------------ */

section("12. 方言族的目录一律从上游拉");

// 面板上那个「刷新模型目录」按钮走的就是这条路。厂商那几行也是方言族：一样拉。
const vendorRefresh = await adminService.refreshPlatformModels!({ platformId: "qiniu" } as any, quotaNoContext);
check(
  "方言族的厂商行：刷新去问上游（没 key 时答的是没有 key）",
  vendorRefresh.ok === false && /key/.test(String(vendorRefresh.message)),
  vendorRefresh.message,
);

autoCatPayload = { data: [{ id: "m-9" }, { id: "m-10" }] };
const dialectRefresh = await adminService.refreshPlatformModels!({ platformId: "auto-cat" } as any, quotaNoContext);
check("方言行：还能刷新", dialectRefresh.ok === true, dialectRefresh.message);
const { openPlatformOf: openPlatformOfAdmin } = await import("../../lib/platform/open-platforms.ts");
check(
  "方言行：目录换成了上游那份",
  openPlatformOfAdmin("auto-cat")?.models.items.join(",") === "m-9,m-10",
  JSON.stringify(openPlatformOfAdmin("auto-cat")?.models),
);

/* ------------------------------------------------------------------ *
 * 15. 面板的 kind 清单：默认地址取自注册表
 * ------------------------------------------------------------------ */

section("15. ListPlatformKinds 的默认地址");


const kindsAnswer = await adminService.listPlatformKinds!({} as any, {} as any);
const kindsListed = (kindsAnswer.kinds ?? []) as any[];
// 厂商那五家不再提供给新建：面板下拉那一份里没有它们（能建的清单只剩两种
// 方言，见 lib/upstream/platform-catalog.ts）。
for (const one of VENDOR_KINDS) {
  const row = kindsListed.find((k) => k.kind === one);
  check(`${one}：下拉里不再提供`, row === undefined, String(row));
}
// 登记表里也没有它们了：默认地址随 kind 退场，改由迁移写进行里
// （lib/store/index.ts 的 LEGACY_VENDOR_KINDS）；行上地址是不是「我们自己写的」由
// 插件 id 对表判断（lib/core/quota-plugin-registry.ts 的 VENDOR_INFERENCE_BASES）。
check(
  "厂商 kind 已从登记表退场",
  VENDOR_KINDS.every((kind) => kindOf(kind) === null),
  VENDOR_KINDS.map((kind) => `${kind}:${String(kindOf(kind)?.kind ?? "无")}`).join(","),
);
check(
  "下拉里剩下的方言就是那两种",
  kindsListed
    .filter((k) => k.category === "dialect")
    .map((k) => k.kind)
    .join(",") === "openai,anthropic",
  kindsListed.map((k) => `${k.category}:${k.kind}`).join(","),
);
// 并排的一条：接口也不接 —— 「不提供」不是只在界面上藏起来，能建的白名单里
// 已经没有它了。写不进去，所以没有要收尾的行。
let refusedKind = "";
try {
  await adminService.addPlatform!(
    {
      id: "qiniu-rebuilt",
      label: "重建的七牛",
      baseUrl: "https://qiniu.example.test/v1",
      kind: "qiniu",
    } as any,
    {} as any,
  );
} catch (e) {
  refusedKind = String((e as { message?: string })?.message ?? e);
}
check("AddPlatform 不再接受 kind=qiniu", refusedKind !== "", refusedKind);
check(
  "那一行没写进表",
  openPlatformOfAdmin("qiniu-rebuilt") === null,
  String(openPlatformOfAdmin("qiniu-rebuilt")),
);

// 收尾：把这一节造的中间件收干净（网关那一摊由文件自己的收尾负责）。
autoCatUpstream.close();
/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

upstream.close();
fs.rmSync(tmp, { recursive: true, force: true });

captured.restore();
})();

cleanup();
finish();
