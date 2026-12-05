// test/admin/upstreams.ts — 面板与路由同一套口径：没有可用凭据。
//
//   node --experimental-strip-types test/admin/upstreams.ts
//
// 离线：一个请求都不发出去。
//
// 造一个平台：账号开着，但只有门户 cookie，没有推理用的 API key（七牛云的两
// 段凭据）。这时面板这一层与判定必须说同一个词：
//
//   判定（lib/platform/platform-state.ts） → no_credential
//   面板的状态（lib/admin/upstreams.ts）  → UPSTREAM_STATE_NO_CREDENTIAL
//   面板的凭据                            → CREDENTIAL_STATE_MISSING
//   面板的平台行（lib/admin/service.ts）  → UPSTREAM_STATE_NO_CREDENTIAL（state 枚举）
//   面板的模型层（lib/admin/models.ts）   → UNPUBLISHED_REASON_NO_CREDENTIAL / blocker=NO_CREDENTIAL
//
// 然后把 API key 填上：两边同时变成可用。
//
// 另外两种「凭据的事」也要分得清：会话过期了（定时器还没刷好，不是没配好）
// 与凭据读不出来（网关自己的故障）。这两件都跟「没有凭据」不是一回事。
//
// 最后验一遍：十个 kind 的推理凭据由注册表说了算 —— 凭据表里每一段的
// inference 标记都得跟注册表一致。
//
// 另外三种「接不了」也要分得清：没有账号、账号都关着、没有可用凭据 ——
// 要人做的东西不一样，面板得说得出是哪一件。
//
// 为什么先让额度刷新那一轮跑完：面板算东西的时候会看一眼额度快照，快照旧了
// 就在后台刷新一轮，那一轮会去问上游。先让它在没有账号的时候跑完（没有账号
// 就没有上游可问，一个请求都发不出去），之后再造账号 —— 面板再算的时候快照
// 是新的，刷新不会被触发。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";


/** 消息里有 BigInt，JSON.stringify 会被绊倒。 */
function show(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? String(item) : item)) ?? String(value);
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ *
 * 准备
 * ------------------------------------------------------------------ */

section("准备：额度刷新那一轮先跑完（那时还没有账号）");

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "admin-parity-"));
// 数据目录要在导入库模块之前定下来：store 是进程里的单例。
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, setProviderEnabled } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { writePluginField } = await import("../../lib/core/quota-plugin-credentials.ts");
const { QINIU_ACCOUNT_FIELD } = await import("../../lib/qiniu/account.ts");
// 迁移后推理 key 的写入口就是面板那条路（kind=openai 的凭据声明）。
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { setSecret, store } = await import("../../lib/store/index.ts");
const { allKinds } = await import("../../lib/upstream/provider-kinds.ts");
const { isPlatform } = await import("../../lib/platform/platforms.ts");
const { canInfer, credentialsOf } = await import("../../lib/account/credentials.ts");
const { listAccounts } = await import("../../lib/admin/accounts/views.ts");
const { platformAvailability } = await import("../../lib/router/availability.ts");
const {
  healthRefreshing,
  healthSnapshot,
  upstreamCredential,
  upstreamState,
} = await import("../../lib/admin/upstreams.ts");
const { publishedModels, savePublishedModel } = await import("../../lib/admin/models.ts");
const { adminService } = await import("../../lib/admin/service.ts");
const {
  CredentialState,
  TargetBlocker,
  UnpublishedReason,
  UpstreamState,
} = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

/** 面板的平台行（面板那一层看到的那个平台）。 */
async function platformRow(id: string): Promise<any> {
  const listed = await adminService.listUpstreams!({} as any, {} as any);
  return (listed.upstreams ?? []).find((u) => u.id === id);
}

healthSnapshot();
for (let i = 0; i < 300 && healthRefreshing(); i++) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
check("额度刷新那一轮已经跑完（那时没有账号，没有请求出去）", !healthRefreshing());

/* ------------------------------------------------------------------ *
 * 一、没有账号
 * ------------------------------------------------------------------ */

section("没有账号");

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
insertVendorPlatform("qiniu");
insertVendorPlatform("xinghuo");
insertVendorPlatform("sensenova");
insertVendorPlatform("intern-ai");
insertVendorPlatform("tokenrhythm");

const empty = platformAvailability("xinghuo");
check("判定 → no_account", empty.state === "no_account", empty.state);
check("面板的状态 → NO_CREDENTIAL（枚举里没有「没有账号」这一项）", upstreamState("xinghuo") === UpstreamState.NO_CREDENTIAL, String(upstreamState("xinghuo")));
const emptyRow = await platformRow("xinghuo");
check(
  "平台行分得出「没有账号」（没有账号这一档落在 NO_CREDENTIAL 上，靠账号数区分）",
  emptyRow?.state === UpstreamState.NO_CREDENTIAL && emptyRow?.accountCount === 0,
  show({ state: emptyRow?.state, accounts: emptyRow?.accountCount }),
);
check("面板说这个平台一个账号都没有", emptyRow?.accountCount === 0, String(emptyRow?.accountCount));
check("面板说这个平台没有开着的账号", emptyRow?.hasEnabledAccount === false, String(emptyRow?.hasEnabledAccount));

/* ------------------------------------------------------------------ *
 * 二、开着但没有推理凭据（反证的核心）
 * ------------------------------------------------------------------ */

section("账号开着，但只有门户 cookie，没有推理凭据");

const made = addAccount({ platform: "qiniu", alias: "测试七牛" });
if (!made.ok || !made.id) throw new Error(`加不了七牛云的账号：${made.message}`);
const accountId = String(made.id);
// 只填门户 cookie：额度问得到，推理发不出去 —— 那不是推理凭据。
writePluginField(accountId, QINIU_ACCOUNT_FIELD, "pc-test-cookie");

const judged = platformAvailability("qiniu");
check("判定 → no_credential", judged.state === "no_credential", judged.state);
check("判定说没有能接的账号", judged.usable.length === 0 && judged.serving.length === 0, judged.state);

check("面板的状态 → UPSTREAM_STATE_NO_CREDENTIAL", upstreamState("qiniu") === UpstreamState.NO_CREDENTIAL, String(upstreamState("qiniu")));
const credential = upstreamCredential("qiniu");
check("面板的凭据 → CREDENTIAL_STATE_MISSING", credential.status === CredentialState.MISSING, String(credential.status));
check("面板的凭据说得出没有推理凭据", credential.detail.includes("推理"), credential.detail);
check("面板的凭据不给令牌", credential.fingerprint === "", credential.fingerprint);

const qiniuRow = await platformRow("qiniu");
check("平台行的状态 → UPSTREAM_STATE_NO_CREDENTIAL", qiniuRow?.state === UpstreamState.NO_CREDENTIAL, show(qiniuRow?.state));
check("平台行的状态 → NO_CREDENTIAL（面板据此渲染「填 key 或登录」）", qiniuRow?.state === UpstreamState.NO_CREDENTIAL, show(qiniuRow?.state));
check(
  "平台行给了凭据种类与缺失状态（面板据此知道该填什么）",
  qiniuRow?.credential?.status === CredentialState.MISSING && Boolean(qiniuRow?.credential?.kind),
  show(qiniuRow?.credential),
);
check("平台行的凭据 → CREDENTIAL_STATE_MISSING", qiniuRow?.credential?.status === CredentialState.MISSING, show(qiniuRow?.credential));
check("平台行说这个平台开着（开关是账号上的事）", qiniuRow?.enabled === true && qiniuRow?.hasEnabledAccount === true, show({ enabled: qiniuRow?.enabled, has: qiniuRow?.hasEnabledAccount }));
check("平台行说名下有一个账号", qiniuRow?.accountCount === 1, String(qiniuRow?.accountCount));

// 模型那一层：目标接不了，而且要说得清是「没有可用凭据」。
savePublishedModel({
  id: "parity-qiniu",
  displayName: "parity-qiniu",
  enabled: true,
  strategy: "single",
  // PublishedModelInput 要求这一格（面板不发就是不选档），这里不发任何档。
  effortOptions: [],
  targets: [
    { groupName: "qiniu", upstreamModel: "deepseek/deepseek-v4.1-flash-1017", weight: 10, enabled: true },
  ],
});
const model = publishedModels().find((m) => m.id === "parity-qiniu");
check("模型层 → UNPUBLISHED_REASON_NO_CREDENTIAL", model?.unpublishedReason === UnpublishedReason.NO_CREDENTIAL, String(model?.unpublishedReason));
check("模型层说没有公布", model?.published === false, show(model?.published));
const target = model?.targets?.[0];
check("目标接不了", target?.blocked === true, show(target));
check("目标的 blocker → NO_CREDENTIAL", target?.blocked === true && target?.blocker === TargetBlocker.NO_CREDENTIAL, show(target));

/* ------------------------------------------------------------------ *
 * 三、账号都关着
 * ------------------------------------------------------------------ */

section("账号都关着");

setProviderEnabled(accountId, false);
const off = platformAvailability("qiniu");
check("判定 → accounts_off", off.state === "accounts_off", off.state);
check("面板的状态 → UPSTREAM_STATE_DISABLED", upstreamState("qiniu") === UpstreamState.DISABLED, String(upstreamState("qiniu")));
const offRow = await platformRow("qiniu");
check("平台行的状态 → DISABLED，且没有开着的账号", offRow?.state === UpstreamState.DISABLED && offRow?.hasEnabledAccount === false, show({ state: offRow?.state, has: offRow?.hasEnabledAccount }));
check("平台行说这个平台没有开着的账号", offRow?.hasEnabledAccount === false, String(offRow?.hasEnabledAccount));
setProviderEnabled(accountId, true);

/* ------------------------------------------------------------------ *
 * 四、填上 API key：两边同时变成可用
 * ------------------------------------------------------------------ */

section("把 API key 填上：两边同时变成可用");

// 七牛的地址认出了插件，凭据是两段：数组短了服务端整单不改。第二段留空
// （门户 cookie 本来就没有）。
setProviderKeys(accountId, ["sk-test-key", ""]);

const ready = platformAvailability("qiniu");
check("判定 → ready", ready.state === "ready", ready.state);
check("判定说有一个能接的账号", ready.usable.length === 1, String(ready.usable.length));
check("面板的状态 → UPSTREAM_STATE_READY", upstreamState("qiniu") === UpstreamState.READY, String(upstreamState("qiniu")));
const readyCredential = upstreamCredential("qiniu");
// 迁移后这一层的词由通用方言那份声明说（openPlatformStatus）："usable"。
check("面板的凭据 → 有能用的凭据", readyCredential.status === CredentialState.USABLE, String(readyCredential.status));
check(
  "填上 key 之后凭据只给前 10 个字符",
  readyCredential.fingerprint.startsWith("sk-test-key".slice(0, 10)) &&
    !readyCredential.fingerprint.includes("sk-test-key"),
  readyCredential.fingerprint,
);
const readyRow = await platformRow("qiniu");
check("平台行的状态 → UPSTREAM_STATE_READY", readyRow?.state === UpstreamState.READY, show(readyRow?.state));
check("平台行的账号计数说明没有冷却、有一个开着的账号", readyRow?.enabledAccounts === 1 && readyRow?.coolingAccounts === 0, show({ enabled: readyRow?.enabledAccounts, cooling: readyRow?.coolingAccounts }));
const readyModel = publishedModels().find((m) => m.id === "parity-qiniu");
check("模型层 → 公布了", readyModel?.published === true, show(readyModel?.published));
check("目标不再接不了", readyModel?.targets?.[0]?.blocked === false, show(readyModel?.targets?.[0]));

/* ------------------------------------------------------------------ *
 * 五、会话过期：不是「没有凭据」
 * ------------------------------------------------------------------ */

section("会话过期了");

// 会话型平台的推理凭据就是登录会话。会话过期只说明定时器还没刷好 —— 说成
// 「没有凭据」会把人引到「填 API Key」上，而这类平台压根没有 API Key 这一说。
// Nothing seeds simulated client rows at startup: create the row the account hangs off.
ensureSimulatedPlatform("qoder");
const expiredAccount = addAccount({ platform: "qoder", alias: "会话过期的" });
if (!expiredAccount.ok || !expiredAccount.id) {
  throw new Error(`加不了 Qoder 的账号：${expiredAccount.message}`);
}
const expiredId = String(expiredAccount.id);
setSecret(`session:provider:${expiredId}`, "session", {
  accessToken: "dt-expired-token",
  // 已经过期：定时器还没刷到这一轮。
  expiresAtMs: Date.now() - 60_000,
  generation: 1,
});

const expiredJudged = platformAvailability("qoder");
check("会话过期 → credential_expired", expiredJudged.state === "credential_expired", expiredJudged.state);
// 上一条已钉住 state === "credential_expired"，再比对 "no_credential" 是永真的
// 冗余（TS2367），判定本身已经分得出这两种状态，断言强度不变。
check("会话过期 → 状态里分得出过期与没有凭据", expiredJudged.state === "credential_expired", expiredJudged.state);
check(
  "会话过期 → 没有恢复时刻（等刷新不是定时器能算的事）",
  expiredJudged.untilMs === null,
  String(expiredJudged.untilMs),
);
check("会话过期 → 那个账号接不了", expiredJudged.usable.length === 0, String(expiredJudged.usable.length));
check(
  "面板的状态 → CREDENTIAL_EXPIRED",
  upstreamState("qoder") === UpstreamState.CREDENTIAL_EXPIRED,
  String(upstreamState("qoder")),
);
const expiredRow = await platformRow("qoder");
check(
  "平台行的状态 → CREDENTIAL_EXPIRED",
  expiredRow?.state === UpstreamState.CREDENTIAL_EXPIRED,
  show(expiredRow?.state),
);
check("平台行分得出过期与没有凭据", expiredRow?.state === UpstreamState.CREDENTIAL_EXPIRED && expiredRow?.state !== UpstreamState.NO_CREDENTIAL, show(expiredRow?.state));

/* ------------------------------------------------------------------ *
 * 六、每个 kind 的推理凭据：注册表说了算
 * ------------------------------------------------------------------ */

section("每个 kind 的推理凭据");

const kinds = allKinds();
// 断言名单而不是个数：加一个 kind 就变红太脆，注册表里该有谁才是要守的。
const kindNames = kinds.map((k) => k.kind);
// 厂商 kind 退场：注册表里只剩模拟客户端与两种方言。
const wantedKinds = ["openai", "anthropic", "minimax", "qoder", "workbuddy", "zcode"];
check(
  "注册表里有那几个 kind",
  wantedKinds.every((name) => kindNames.includes(name)),
  kindNames.join(","),
);

for (const kind of kinds) {
  // 注册表说这一类上游的推理凭据是哪一份（inferWith）；判定函数说的必须是同一件
  // 事 —— 凭据的形态（session / api_key）说它自己是不是那一份。
  check(
    `${kind.kind}：会话是不是推理凭据跟注册表一致`,
    canInfer(kind.kind, "session") === (kind.inferWith === "session"),
    kind.inferWith,
  );
  check(
    `${kind.kind}：key 是不是推理凭据跟注册表一致`,
    canInfer(kind.kind, "api_key") === (kind.inferWith === "api_key"),
    kind.inferWith,
  );
  check(`${kind.kind}：登录账号不是推理凭据`, canInfer(kind.kind, "login") === false);
  check(`${kind.kind}：门户 cookie 不是推理凭据`, canInfer(kind.kind, "cookie") === false);
}

// 没登记的 kind：一律不是推理凭据 —— 没有登记就没有这一类上游的规矩，
// 猜不得。（开放平台那一类现在登记了，所以它的推理凭据是那把 API key。）
check(
  "没登记的 kind 不是推理凭据",
  canInfer("no-such-kind", "api_key") === false && canInfer("", "session") === false,
);

/**
 * 给一个账号把凭据配齐（会话型的形状）。
 *
 * 厂商那五类（sensenova / intern-ai / tokenrhythm / qiniu / xinghuo）随 kind
 * 退场，它们的分支一起删；剩下的每一家推理凭据都是登录会话。
 */
function seedCredentials(kind: string, accountId: string): void {
  const session = `session:provider:${accountId}`;
  const year = Date.now() + 365 * 24 * 3600 * 1000;
  if (kind === "minimax" || kind === "qoder" || kind === "workbuddy" || kind === "zcode") {
    setSecret(session, "session", { accessToken: "at-test", expiresAtMs: year, generation: 1 });
  }
}

// 每个 kind 用哪个平台建账号。平台的 id 就是目录里的 id（lib/upstream/platform-catalog.ts
// 的 SIMULATED_CLIENTS 与 PLATFORM_TEMPLATES）：平台全在表里，每一类都造得出账号。
const KIND_PLATFORM: Record<string, string> = {
  minimax: "minimax",
  qoder: "qoder",
  workbuddy: "workbuddy-cn",
  zcode: "zcode",
};

for (const kind of kinds) {
  const platform = KIND_PLATFORM[kind.kind] ?? "";
  if (!platform) {
    // 兜底：表里没有这个 kind 的平台就造不出这一类的账号 —— credentialsOf
    // 的这一支今天验不了（注册表那一半上面已经验过：canInfer 与 inferWith
    // 一致）。这一行不是恒真：哪天这一类有了平台，它就会失败，那时该把真正的
    // credentialsOf 断言补上。
    check(
      `${kind.kind}：还没有平台模板（这一类只能验注册表那一半）`,
      !isPlatform(kind.kind),
      `${kind.kind} 现在是平台了：给它补上 credentialsOf 的断言`,
    );
    continue;
  }
  ensureSimulatedPlatform(platform);
  const made = addAccount({ platform, alias: `测试 ${kind.kind}` });
  if (!made.ok || !made.id) {
    check(`${kind.kind}：账号建得起来`, false, made.message);
    continue;
  }
  seedCredentials(kind.kind, String(made.id));
  const rows = credentialsOf(String(made.id));
  const inferred = rows.filter((r) => r.inference).map((r) => r.kind);
  check(
    `${kind.kind}：推理凭据只有 ${kind.inferWith} 那一段`,
    inferred.length === 1 && inferred[0] === kind.inferWith,
    inferred.join(",") || "（一段都没有）",
  );
  check(
    `${kind.kind}：每一段的 inference 都跟注册表一致`,
    rows.every((r) => r.inference === canInfer(kind.kind, r.kind)),
    rows.map((r) => `${r.kind}:${r.inference ? "是" : "否"}`).join(","),
  );
}

/* ------------------------------------------------------------------ *
 * 七、凭据读不出来：不是「平台没配好」
 * ------------------------------------------------------------------ */

section("凭据读不出来");

// 让凭据真的读不出来：把 secrets 表拿走。这是网关自己的故障，不是运维没配好
// —— 判定读到的是异常，它要说的是「读不出来」，不是「没有凭据」。
store().exec("DROP TABLE secrets");

const broken = platformAvailability("qiniu");
check("凭据读不出来 → credential_unknown", broken.state === "credential_unknown", broken.state);
check(
  "读不出来的账号不进 usable（不可验证的账号不该被派发挑中）",
  broken.usable.length === 0,
  String(broken.usable.length),
);
check("读不出来的账号仍算名下有账号", broken.serving.length > 0, String(broken.serving.length));
// 同上：state === "credential_unknown" 已钉住，!== "no_credential" 是永真的冗余。
check("状态里分得出「凭据读不出来」与「没有凭据」", broken.state === "credential_unknown", broken.state);
check(
  "没有恢复时刻（读不出来不是定时器能算的事）",
  broken.untilMs === null,
  String(broken.untilMs),
);
const authLogText = fs.existsSync(path.join(DATA_DIR, "auth.log"))
  ? fs.readFileSync(path.join(DATA_DIR, "auth.log"), "utf8")
  : "";
check("读凭据失败落了 auth.log", authLogText.includes("的凭据失败"), authLogText.slice(-160));

// 账号那一层：一个账号的凭据读不出来，不能让整页挂掉。
//
// 面板的账号表是 listAccounts 算出来的：它一抛，ListUpstreams 与 ListAccounts
// 一起挂，面板上连「凭据读不出来」那一格都看不到。
const accounts = listAccounts();
check("凭据读不出来时账号列表照样列得出来", accounts.length > 0, String(accounts.length));
const brokenAccount = accounts.find((a) => a.id === accountId);
check("读不出来的账号没有被丢掉", Boolean(brokenAccount), "账号不见了");
check(
  "读不出来的账号标成不可用（error，不是「没有凭据」）",
  brokenAccount?.status === CredentialState.ERROR,
  String(brokenAccount?.status),
);
check(
  "读不出来的账号说得出「凭据读不出来」",
  String(brokenAccount?.detail ?? "").includes("凭据读不出来"),
  String(brokenAccount?.detail),
);

// 面板的平台行也要列得出来：它走的是同一条路。
let brokenRow: unknown = null;
// catch binds unknown, and this assertion reads the error's message
let brokenRowError: any = null;
try {
  brokenRow = await platformRow("qiniu");
} catch (e) {
  brokenRowError = e;
}
check(
  "凭据读不出来时面板的上游行照样列得出来",
  brokenRow !== null,
  String(brokenRowError?.message ?? ""),
);

/* ------------------------------------------------------------------ *
 * 额度属于谁：平台 id、账号 id、名字
 * ------------------------------------------------------------------ *
 *
 * kind 只回答「这家平台怎么读快照」，归属是账号行的事（上游出口一处定下来）。
 * 每个 kind 各写一遍迟早写错：2026-11-09 四个 kind 把平台 id 填成了账号 id，
 * 面板把「8」当成上游，刷新额度问错了范围。这里的账号 id 故意不叫 minimax
 * ——两个 id 长得一样时分不出是谁写错了。
 */
section("额度属于谁");

const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { upstreamQuotas, mergeQuotas } = await import("../../lib/admin/upstreams.ts");
const { quotaMessage } = await import("../../lib/admin/service.ts");

// 账号行的平台还得在：平台行是用户在面板上自己建的。
ensureSimulatedPlatform("minimax");

// 账号 id 用这一行真实的 id（不写死）：写死的号会跟别的段的账号撞上，
// 而这里要钉的是「归属认账号行的 id，不是平台 id」。
const ownershipAccount = addAccount({ platform: "minimax", alias: "Token Plan" });
const ownershipAccountId = String(ownershipAccount.id ?? "");
if (!ownershipAccount.ok || !ownershipAccountId) {
  throw new Error(`账号建不出来：${JSON.stringify(ownershipAccount)}`);
}

const identityNow = Date.now();
putHealthSnapshot({
  minimax: {
    [ownershipAccountId]: {
      credits: [
        { granted: 100, remaining: 60, consumed: 40, expireAtMs: identityNow + 7 * 24 * 3600_000, creditType: 2 },
      ],
    },
  },
} as any);

const ownership = (await upstreamQuotas("minimax")).find((view) => view.accountId === ownershipAccountId);
check("这个账号有一份额度", Boolean(ownership), JSON.stringify(ownership));
check("upstreamId 是平台 id", ownership?.upstreamId === "minimax", String(ownership?.upstreamId));
check("accountId 是账号 id", ownership?.accountId === ownershipAccountId, String(ownership?.accountId));
check("accountName 是账号行上的名字", ownership?.accountName === "Token Plan", String(ownership?.accountName));

// 契约那一格：面板的卡片标题用它，没有名字才是空串。
const contracted = ownership ? quotaMessage(ownership) : null;
check("契约里带着名字", contracted?.accountName === "Token Plan", String(contracted?.accountName));

// 合并的那一步也要带上名字：同一个账号的两条（一条余额、一条积分）合成一条时，
// 归属跟着第一条走。漏了这一格，面板上的账号卡片就只剩 id。
const mergedNamed = mergeQuotas([
  {
    upstreamId: "minimax",
    accountId: ownershipAccountId,
    accountName: "Token Plan",
    balance: { availableCny: 10, currency: "CNY", lots: [], nextExpiryAt: 0, expiringCny: 0 },
  },
  {
    upstreamId: "minimax",
    accountId: ownershipAccountId,
    accountName: "Token Plan",
    credits: { total: 100, used: 40, remaining: 60, lots: [], note: "" },
  },
]);
check("合并后带着名字", mergedNamed?.accountName === "Token Plan", String(mergedNamed?.accountName));
check("合并后 upstreamId 取第一条", mergedNamed?.upstreamId === "minimax", String(mergedNamed?.upstreamId));
check("合并后 accountId 取第一条", mergedNamed?.accountId === ownershipAccountId, String(mergedNamed?.accountId));

// 没有名字就是空串：不编一个名字，也不借隔壁账号的名字。
const mergedUnnamed = mergeQuotas([
  {
    upstreamId: "minimax",
    accountId: ownershipAccountId,
    balance: { availableCny: 10, currency: "CNY", lots: [], nextExpiryAt: 0, expiringCny: 0 },
  },
  {
    upstreamId: "minimax",
    accountId: ownershipAccountId,
    credits: { total: 100, used: 40, remaining: 60, lots: [], note: "" },
  },
]);
check("没有名字就是空串", mergedUnnamed?.accountName === "", JSON.stringify(mergedUnnamed?.accountName));

/* ------------------------------------------------------------------ *
 * 用尽了没有：判据住在 lib/runtime/quota-rows.ts
 * ------------------------------------------------------------------ *
 *
 * 判据原先在 lib/admin/upstreams/views.ts：路由与 /health 要凭它决定还发不发请求，
 * 却得先绕进管理接口那一层。搬到 runtime 之后，这一组钉住搬过去的函数，并且钉住
 * 「/health 那一格真的调了它」—— 判据对了却没人调，等于没搬。
 *
 * 问的是**账号 id**：/health 里每个账号的 outOfCredits 那一格、以及面板账号行上的
 * 状态，都是这么问的；没有别处按平台 id 问它。
 */
const { outOfCredits: accountOutOfCredits } = await import("../../lib/runtime/quota-rows.ts");

section("额度用尽：判据跟着搬到 runtime，调用点还在");

const EMPTY_PROBE = { state: "no_quota", views: [], recoverAt: null, message: "资源包全部用尽" };
const UNASKED_PROBE = { state: "missing", views: [], recoverAt: null, message: "" };

putHealthSnapshot({ plugins: { qiniu: { [accountId]: EMPTY_PROBE } } } as any);
check(
  "门户说资源包全空了 → 这个账号算用尽",
  accountOutOfCredits(accountId) === true,
  String(accountOutOfCredits(accountId)),
);

// 控制组：问不到额度是「不知道」，不是「没有」—— 不然每个没配 cookie 的账号都会
// 被系统当成破产，路由再也不往里发请求。
putHealthSnapshot({ plugins: { qiniu: { [accountId]: UNASKED_PROBE } } } as any);
check(
  "问不到额度 → 不算用尽",
  accountOutOfCredits(accountId) === false,
  String(accountOutOfCredits(accountId)),
);

// 判据在 runtime，调用点在路由：两边都得在，才算真的搬过去了。
const healthRouteSource = fs.readFileSync(new URL("../../lib/router/app.ts", import.meta.url), "utf8");
check(
  "/health 那一格真的调了它（判据对了但没人调就是白搬）",
  /outOfCredits:\s*safe\(\(\)\s*=>\s*outOfCredits\(row\.id\)\)/.test(healthRouteSource),
  "",
);

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
