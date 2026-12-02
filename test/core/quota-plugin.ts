// test/quota-plugin-check.ts — 额度插件：注册表、七牛那一份、开放平台怎么用它。
//
//   node --experimental-strip-types test/quota-plugin-check.ts
//
// 离线：门户是假上游（globalThis.fetch 在这里被换掉），凭据是编的，数据库是
// 临时目录。没有任何一次请求出机器。

import fs from "node:fs";
import { captureLog } from "../shared/log-capture.ts";

const DATA_DIR = "/tmp/opencode/test-quota-plugin";
process.env.FACADE_DATA_DIR = DATA_DIR;
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const {
  allQuotaPlugins,
  declareNoQuotaPlugin,
  noQuotaPluginReason,
  quotaPluginForBaseUrl,
  quotaPluginOf,
  registerQuotaPlugin,
} = await import("../../lib/core/quota-plugins.ts");
import type { QuotaPlugin } from "../../lib/core/quota-plugin-registry.ts";
// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { parseRespackOverview, fetchQiniuQuota } = await import("../../lib/qiniu/quota.ts");
const { qiniuQuotaPlugin } = await import("../../lib/qiniu/quota-plugin.ts");
const { qiniuAccountId, QINIU_ACCOUNT_FIELD } = await import("../../lib/qiniu/account.ts");
const { writeOpenPlatformKey } = await import("../../lib/upstream/open-platform-credentials.ts");
const { pluginFieldOf, writePluginField } = await import("../../lib/core/quota-plugin-credentials.ts");
const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { store } = await import("../../lib/store/index.ts");

import { check, section, finish } from "../shared/harness.ts";

/** 深比较：键的顺序不算差别。 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    return a.every((item, i) => same(item, b[i]));
  }
  const ka = Object.keys(a as object).sort();
  const kb = Object.keys(b as object).sort();
  if (ka.join(",") !== kb.join(",")) {
    return false;
  }
  return ka.every((key) => same((a as any)[key], (b as any)[key]));
}

/* ------------------------------------------------------------------ *
 * 注册表
 * ------------------------------------------------------------------ */

section("注册表");

check("七牛那个插件在", quotaPluginOf("qiniu") !== null);
check("认得七牛那个插件", quotaPluginOf("qiniu") === qiniuQuotaPlugin);
check("没有登记的插件是 null", quotaPluginOf("no-such-plugin") === null);
check(
  "全部插件里有七牛那个",
  allQuotaPlugins().some((p) => p.id === "qiniu"),
  allQuotaPlugins().map((p) => p.id).join(","),
);

// 声明成插件本尊：字面量不标注的话 state 会被放宽成 string。
const dummy: QuotaPlugin = {
  id: "dummy-plugin",
  label: "假的",
  baseUrls: [],
  fields: [],
  probe: async () => ({ state: "unknown", views: [], recoverAt: null, message: "假的插件没去问" }),
};
registerQuotaPlugin(dummy);
check("新注册的插件认得", quotaPluginOf("dummy-plugin") === dummy);
check(
  "全部插件里有新注册的那个",
  allQuotaPlugins().some((p) => p.id === "dummy-plugin"),
);
let duplicateThrew = false;
try {
  registerQuotaPlugin(dummy);
} catch {
  duplicateThrew = true;
}
check("同一个 id 注册两次 → 抛错", duplicateThrew);
check(
  "重名的那次没有把原来那份顶掉",
  quotaPluginOf("dummy-plugin") === dummy,
);

/* ------------------------------------------------------------------ *
 * 门户的回答（形状照真的那样，值是编的）
 * ------------------------------------------------------------------ */

const OVERVIEW = {
  code: 200,
  message: "success",
  data: {
    records: [
      {
        item_code: "respack-general",
        item_name: "通用资源包",
        zone_name: "华东",
        total_surplus: "10000",
        month_used: "7000",
        month_remain: "3000",
        respack_unit: "k/tokens",
        update_time: 1767225600,
      },
      {
        item_code: "respack-multimodal",
        item_name: "多模态资源包",
        zone_name: "华北",
        total_surplus: "5000",
        month_used: "3000",
        month_remain: "2000",
        respack_unit: "k/tokens",
        update_time: 1767225600,
      },
    ],
  },
};

/** 快照里那一份：两个包。 */
const QUOTA = { respacks: parseRespackOverview(OVERVIEW), at: 1767225600000 };

/**
 * 假上游。两台：门户（代码里写死的那台）与自建端点（平台行上填的那台）。
 *
 * 别的地址一律当作出错 —— 一次请求都不许出机器。
 */
/** 自建端点。用户会填的形状：带 /v1 前缀。 */
const SELF_HOSTED_BASE = "https://self-hosted.invalid/v1";
/** 门户的主机：额度插件问的就是这一台（lib/qiniu/config.ts 的 QINIU_PORTAL_BASE）。 */
const PORTAL_HOST = "portal.qiniu.com";
/** 门户收到了几次请求。 */
let portalCalls = 0;
/** 自建端点收到了哪些地址（看主机与路径）。 */
const selfCalls: string[] = [];
/** 最近一次门户请求的地址。 */
let lastPortalUrl = "";
/** 门户这一轮答什么（换它来演「一包不剩」）。 */
let portalBody: unknown = OVERVIEW;
globalThis.fetch = (async (input: Request | string) => {
  const url = String(typeof input === "string" ? input : (input?.url ?? ""));
  const host = new URL(url).host;
  if (host === PORTAL_HOST) {
    lastPortalUrl = url;
    portalCalls++;
    return new Response(JSON.stringify(portalBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.startsWith(`${SELF_HOSTED_BASE}/`) || url.startsWith("https://self-hosted.invalid/")) {
    selfCalls.push(url);
    return new Response(JSON.stringify(portalBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  throw new Error(`这个测试只认假门户与假自建端点：${url}`);
}) as typeof fetch;

/* ------------------------------------------------------------------ *
 * 七牛那个插件
 * ------------------------------------------------------------------ */

section("七牛的插件");

const { QINIU_INFER_BASE } = await import("../../lib/qiniu/config.ts");
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
// 行上的地址写死成这一类的默认地址（值取自常量）：「行上的地址 == 默认地址
// → 额度问插件自己那台」那条要的就是这个前提。迁移后 kind 是 openai，地址
// 等于登记表里那个插件的原厂商推理地址（VENDOR_INFERENCE_BASES）；插件跟着
// 行走 —— 不指名的话额度探测会被打到行上那台。
insertVendorPlatform("qiniu", "qiniu", { baseUrl: QINIU_INFER_BASE });
const QINIU_ACCOUNT = {
  id: "qiniu-plugin-account",
  platform: "qiniu",
  kind: "qiniu",
  region: "",
  alias: "七牛云插件测试账号",
  enabled: true,
  weight: 0,
  policy: "single",
  createdAt: 0,
  updatedAt: 0,
} as any;

// 凭据是编的：门户 cookie 只用来问额度，这里问的是假门户。
// 两段各在自己的位置：推理 key 在 `:key`，门户 cookie 在插件声明的那一段。
writeOpenPlatformKey(QINIU_ACCOUNT.id, "fake-key");
writePluginField(QINIU_ACCOUNT.id, QINIU_ACCOUNT_FIELD, "fake-cookie=1");

const probed = await qiniuQuotaPlugin.probe(QINIU_ACCOUNT);
check("假门户被问了一次", portalCalls === 1, String(portalCalls));
check("问到了 → ok", probed.state === "ok", JSON.stringify(probed));
check("两个包", probed.views[0]?.credits?.lots?.length === 2, JSON.stringify(probed.views));
check(
  "第一个包剩 3000",
  probed.views[0]?.credits?.lots?.[0]?.remaining === 3000,
  String(probed.views[0]?.credits?.lots?.[0]?.remaining),
);
/** 快照里存的那一份：问回来的结论。 */
const OK_PROBE = { state: probed.state, views: probed.views, recoverAt: probed.recoverAt, message: probed.message };

// 没有门户 cookie 就问不了：那是「没填凭据」，不是「没有资源包」。
const NO_COOKIE = { ...QINIU_ACCOUNT, id: "qiniu-plugin-no-cookie" };
const before = portalCalls;
const nothing = await qiniuQuotaPlugin.probe(NO_COOKIE);
check("没有 cookie → missing", nothing.state === "missing", JSON.stringify(nothing));
check("没有 cookie → 没有额度视图", nothing.views.length === 0, JSON.stringify(nothing.views));
check("没有 cookie → 没有去问门户", portalCalls === before, String(portalCalls));

// The pre-migration fixture keeps its own pack shape, independent of QuotaView
type LegacyPack = {
  itemCode: string;
  itemName: string;
  zoneName: string;
  unit: string;
  remaining: number;
  total: number;
  used: number;
};
type LegacyQuota = { respacks?: LegacyPack[] } | null | undefined;
/**
 * 迁移前的那份实现，留在这儿当尺子。
 *
 * 迁移不许动数字：插件必须给出迁移前 lib/qiniu/register.ts 给出的那一份，一
 * 个字段都不许差。
 */
// The old implementation reports Chinese lot statuses that QuotaView does not model
function legacyQiniuQuotas(provider: { id: string }, quota: LegacyQuota): any[] {
  if (!quota || typeof quota !== "object") {
    return [];
  }
  if (!Array.isArray(quota.respacks)) {
    return [];
  }
  const packs = quota.respacks;
  if (!packs.length) {
    return [];
  }
  const lots = packs.map((pack) => ({
    id: `${pack.itemCode}@${pack.zoneName}`,
    sourceLabel: `${pack.itemName} · ${pack.zoneName}（${pack.unit}）`,
    remaining: pack.remaining,
    expiresAt: 0,
    status: pack.remaining > 0 ? "可用" : "已用尽",
  }));
  const total = packs.reduce((sum: number, pack: LegacyPack) => sum + pack.total, 0);
  const used = packs.reduce((sum: number, pack: LegacyPack) => sum + pack.used, 0);
  const remaining = packs.reduce((sum: number, pack: LegacyPack) => sum + pack.remaining, 0);
  const unit = packs[0]?.unit ?? "";
  return [
    {
      upstreamId: provider.id,
      accountId: provider.id,
      credits: {
        total,
        used,
        remaining,
        lots,
        note: `资源包：${packs.length} 项，剩 ${remaining} ${unit}`,
      },
    },
  ];
}

const pluginViews = probed.views;
// 归属（upstreamId / accountId）是后来修正过的：迁移前的实现把账号 id 当平台
// 写，这条测的是「数字与形状没变」，所以只比数字那一半。归属另有一条断言守着。
// Both plugin and legacy rows are compared as raw objects with two ids removed
const withoutIdentity = (views: any[]): any[] =>
  views.map(({ upstreamId: _upstreamId, accountId: _accountId, ...rest }) => rest);
const legacyViews = legacyQiniuQuotas(QINIU_ACCOUNT, QUOTA);
check(
  "插件的输出与迁移前逐字段相同（归属另测）",
  same(withoutIdentity(pluginViews), withoutIdentity(legacyViews)),
  JSON.stringify(pluginViews),
);

const credits = pluginViews[0]?.credits;
check("报一个额度", pluginViews.length === 1, String(pluginViews.length));
check("两个包报成两条", credits?.lots?.length === 2, String(credits?.lots?.length));
check("剩下的是两个包之和", credits?.remaining === 5000, String(credits?.remaining));
check("总额也是之和", credits?.total === 15000, String(credits?.total));
check("已用也是之和", credits?.used === 10000, String(credits?.used));
check("说明里写着资源包", String(credits?.note ?? "").includes("资源包"), String(credits?.note));
check("说明里写着剩多少", String(credits?.note ?? "").includes("5000"), String(credits?.note));
check(
  "一条 lot 的编号是包与地区",
  credits?.lots?.[0]?.id === "respack-general@华东",
  String(credits?.lots?.[0]?.id),
);
check(
  "一条 lot 的名字带着单位",
  String(credits?.lots?.[0]?.sourceLabel ?? "").includes("k/tokens"),
  String(credits?.lots?.[0]?.sourceLabel),
);
check("资源包没有到期时间", credits?.lots?.[0]?.expiresAt === 0, String(credits?.lots?.[0]?.expiresAt));
check(
  "额度挂在账号上",
  pluginViews[0]?.accountId === QINIU_ACCOUNT.id,
  String(pluginViews[0]?.accountId),
);
check(
  "平台 id 写的是平台，不是账号",
  pluginViews[0]?.upstreamId === QINIU_ACCOUNT.platform,
  `${pluginViews[0]?.upstreamId} / 期望 ${QINIU_ACCOUNT.platform}`,
);

// 门户答「全是 0」：翻成 no_quota，而且不再给数字 —— 数字全零说的是「一包都不剩」，
// 这时候面板要的是一句话。
portalBody = {
  code: 200,
  data: { records: OVERVIEW.data.records.map((row) => ({ ...row, month_remain: "0" })) },
};
const drained = await qiniuQuotaPlugin.probe(QINIU_ACCOUNT);
check("两个包都空了 → no_quota", drained.state === "no_quota", JSON.stringify(drained));
check("见底不给数字", drained.views.length === 0, JSON.stringify(drained.views));
check("见底那句话说了「用尽」", drained.message.includes("用尽"), drained.message);
check("见底没有恢复时刻（资源包不会长回来）", drained.recoverAt === null, String(drained.recoverAt));
portalBody = OVERVIEW;

// 插件要的那一份凭据：门户 cookie 那一段。
const cookieField = qiniuQuotaPlugin.fields.find((f) => f.name === "account");
check("插件要门户 cookie 那一段", cookieField !== undefined);
check("门户 cookie 要遮起来显示", cookieField?.secret === true);
check(
  "字段名就是凭据在库里的那一段",
  qiniuAccountId("some-account").endsWith(`:${cookieField?.name ?? ""}`),
  `${qiniuAccountId("some-account")} / ${cookieField?.name}`,
);

/* ------------------------------------------------------------------ *
 * 种类还是那一份
 * ------------------------------------------------------------------ */

section("种类");

const qiniuKind = kindOf("openai");
const kindSnapshot = {
  plugins: { [qiniuQuotaPlugin.id]: { [QINIU_ACCOUNT.id]: OK_PROBE } },
} as any;

/** 一组额度，去掉两个「这一条是谁的」的 id：它们由 kind 按当前账号行重新写。 */
// The kind rewrites ids, so the comparison reads raw objects from both sides
function withoutIds(views: any[]): any[] {
  return views.map(({ upstreamId: _upstreamId, accountId: _accountId, ...rest }) => rest);
}

check(
  "种类转给插件之后，数字还是那些（两个 id 除外）",
  same(withoutIds(qiniuKind?.quotas(QINIU_ACCOUNT, kindSnapshot) ?? []), withoutIds(pluginViews)),
  JSON.stringify(qiniuKind?.quotas(QINIU_ACCOUNT, kindSnapshot)),
);
// 两个 id 的规矩：upstreamId 是平台（余额页按平台分组），accountId 是这个账号。
const qiniuKindViews = qiniuKind?.quotas(QINIU_ACCOUNT, kindSnapshot) ?? [];
check(
  "upstreamId 是平台、accountId 是账号",
  qiniuKindViews[0]?.upstreamId === QINIU_ACCOUNT.platform && qiniuKindViews[0]?.accountId === QINIU_ACCOUNT.id,
  `${qiniuKindViews[0]?.upstreamId} / ${qiniuKindViews[0]?.accountId}`,
);
check(
  "种类的用尽判定还是那些",
  qiniuKind?.outOfCredits(QINIU_ACCOUNT, kindSnapshot) === false,
);
check(
  "种类没有恢复时间",
  // 分得出「没有钩子」与「钩子答 null」：这里钩子在，答的是 null（不知道）。
  typeof qiniuKind?.recoverAt === "function" && qiniuKind.recoverAt(QINIU_ACCOUNT, kindSnapshot) === null,
  String(qiniuKind?.recoverAt?.(QINIU_ACCOUNT, kindSnapshot)),
);

// 行上的地址对不上任何插件：快照里有份也不读 —— 没有额度不是 0。
const qiniuRowBase = String(openPlatformOf("qiniu")?.baseUrl ?? "");
store().prepare("UPDATE platform SET base_url = ? WHERE id = ?").run("https://strange.invalid/v1", "qiniu");
check(
  "地址对不上插件 → 没有额度视图",
  (qiniuKind?.quotas(QINIU_ACCOUNT, kindSnapshot) ?? []).length === 0,
  JSON.stringify(qiniuKind?.quotas(QINIU_ACCOUNT, kindSnapshot)),
);
check("地址对不上插件 → 不算用尽", qiniuKind?.outOfCredits(QINIU_ACCOUNT, kindSnapshot) === false);
check(
  "地址对不上插件 → 不知道什么时候恢复",
  (qiniuKind?.recoverAt?.(QINIU_ACCOUNT, kindSnapshot) ?? null) === null,
);
store().prepare("UPDATE platform SET base_url = ? WHERE id = ?").run(qiniuRowBase, "qiniu");

/* ------------------------------------------------------------------ *
 * 开放平台：额度走插件
 * ------------------------------------------------------------------ */

section("开放平台");

// 地址对上七牛的规范推理地址 → 插件就是七牛那家；陌生地址 → 没有额度。
createOpenPlatform({ id: "quota-demo", label: "带额度的开放平台", baseUrl: "https://api.qnaigc.com/v1" });
createOpenPlatform({ id: "quota-demo-none", label: "没有额度的开放平台", baseUrl: "https://example.invalid/v1" });
check("地址对上 → 认出七牛的插件", quotaPluginForBaseUrl("https://api.qnaigc.com/v1")?.id === "qiniu");
check("陌生地址 → 没有插件（不是「没配好」）", quotaPluginForBaseUrl("https://example.invalid/v1") === null);

// A fixture provider row: the enum policy field is filled with its wire string
function openAccount(id: string): any {
  return {
    id,
    platform: id,
    kind: "openai",
    region: "",
    alias: id,
    enabled: true,
    weight: 0,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
  };
}

// The probe fixture is a partial HealthSnapshot: only the plugin section is set
function snapshotWithPlugins(plugins: Record<string, Record<string, unknown>>): any {
  return { plugins };
}

const openKind = kindOf("openai");
const withData = snapshotWithPlugins({ qiniu: { "quota-demo": OK_PROBE } });
const openViews = openKind?.quotas(openAccount("quota-demo"), withData) ?? [];
check("选了插件、快照里有数据 → 有额度视图", openViews.length === 1, String(openViews.length));
check(
  "额度视图与插件算出来的一样",
  same(openViews, probed.views.map((view) => ({ ...view, upstreamId: "quota-demo", accountId: "quota-demo" }))),
);
check(
  "选了插件、快照里有数据 → 用尽判定照插件说的",
  openKind?.outOfCredits(openAccount("quota-demo"), withData) === false,
);
check(
  "选了插件、快照里有数据 → 恢复时间照插件说的",
  (openKind?.recoverAt?.(openAccount("quota-demo"), withData) ?? null) === null,
);

const withoutEntry = snapshotWithPlugins({ qiniu: { "somebody-else": OK_PROBE } });
check(
  "快照里没有这个账号的那一份 → 没有额度视图",
  (openKind?.quotas(openAccount("quota-demo"), withoutEntry) ?? []).length === 0,
);
check(
  "快照里没有这个账号的那一份 → 不算用尽",
  openKind?.outOfCredits(openAccount("quota-demo"), withoutEntry) === false,
);
check(
  "快照里没有这个账号的那一份 → 不知道什么时候恢复",
  (openKind?.recoverAt?.(openAccount("quota-demo"), withoutEntry) ?? null) === null,
);

const noPlugin = snapshotWithPlugins({});
check(
  "没有选插件 → 没有额度视图",
  (openKind?.quotas(openAccount("quota-demo-none"), noPlugin) ?? []).length === 0,
);
check(
  "没有选插件 → 不算用尽",
  openKind?.outOfCredits(openAccount("quota-demo-none"), noPlugin) === false,
);
check(
  "没有选插件 → 不知道什么时候恢复",
  (openKind?.recoverAt?.(openAccount("quota-demo-none"), noPlugin) ?? null) === null,
);

check(
  "没声明的平台说不出缘由",
  noQuotaPluginReason("qiniu") === null,
);
declareNoQuotaPlugin("dummy-declared", "只是测一下");
check(
  "声明了就有理由",
  noQuotaPluginReason("dummy-declared") === "只是测一下",
  String(noQuotaPluginReason("dummy-declared")),
);

/* ------------------------------------------------------------------ *
 * 插件要的那几段凭据：开放平台的账号怎么装得下
 * ------------------------------------------------------------------ */

section("插件凭据");

const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { credentialsOf } = await import("../../lib/admin/accounts.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { CredentialState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

// 一段字段就是一行凭据：写了读得回，空串清掉，没写过就是空串。
const FIELD_ACCOUNT = "quota-cred-no-account";
check("没写过的字段是空串", pluginFieldOf(FIELD_ACCOUNT, "account") === "", pluginFieldOf(FIELD_ACCOUNT, "account"));
check("写进去说写了", writePluginField(FIELD_ACCOUNT, "account", "fake-cookie=1") === true);
check(
  "读回来是那个值",
  pluginFieldOf(FIELD_ACCOUNT, "account") === "fake-cookie=1",
  pluginFieldOf(FIELD_ACCOUNT, "account"),
);
check("写空串说没写", writePluginField(FIELD_ACCOUNT, "account", "") === false);
check("清掉之后是空串", pluginFieldOf(FIELD_ACCOUNT, "account") === "", pluginFieldOf(FIELD_ACCOUNT, "account"));

// 端到端：开放平台的账号装得下插件要的那一段，额度也真读得到。
createOpenPlatform({
  id: "quota-demo-qiniu",
  label: "带七牛额度的开放平台",
  // 地址是七牛的规范推理地址：插件按它认出来，门户 cookie 那一段才有入口。
  baseUrl: "https://api.qnaigc.com/v1",
});
const e2e = addAccount({ platform: "quota-demo-qiniu" });
const e2eId = e2e.id ?? "";
check("账号加得起来", e2e.ok === true && e2eId !== "", e2e.message);

const setBoth = setProviderKeys(e2eId, ["sk-demo-inference", "fake-portal-cookie=1"]);
check("两段都写进去了", setBoth.count === 2, String(setBoth.count));
check(
  "文案说的是这两段",
  setBoth.message.includes("推理 Key") && setBoth.message.includes("额度 Cookie"),
  setBoth.message,
);

const rows = credentialsOf(e2eId);
check("凭据表里有两行", rows.length === 2, JSON.stringify(rows.map((r) => [r.kind, r.label, r.inference])));
check(
  "第一行是推理 Key",
  rows[0]?.label === "推理 Key" && rows[0]?.inference === true,
  JSON.stringify(rows[0]),
);
check("第二行是额度 Cookie", rows[1]?.label === "额度 Cookie", JSON.stringify(rows[1]));
check("门户 cookie 不是推理凭据", rows[1]?.inference === false, JSON.stringify(rows[1]));
check("门户 cookie 是能用的", rows[1]?.status === CredentialState.USABLE, String(rows[1]?.status));
check("门户 cookie 有掩码", Boolean(rows[1]?.masked), String(rows[1]?.masked));
check("门户 cookie 有指纹", Boolean(rows[1]?.fingerprint), String(rows[1]?.fingerprint));

const e2eAccount = provider(e2eId) as any;
const e2eProbe = await qiniuQuotaPlugin.probe(e2eAccount);
check("插件从开放平台的账号上问到了额度", e2eProbe.state === "ok", JSON.stringify(e2eProbe));
check("额度读得到", e2eProbe.views.length === 1, JSON.stringify(e2eProbe.views));
check(
  "剩下的还是那些",
  e2eProbe.views[0]?.credits?.remaining === 5000,
  JSON.stringify(e2eProbe.views[0]?.credits),
);

// 只给推理 key：额度是「不知道」，不是「没有」。
// 这个平台选了七牛那个插件（它要一段门户 cookie），所以数组得两段：短的数组
// 服务端整单不改（那是「调用方不知道这个插件要几段」）。第二段留空 = 门户
// cookie 不填。
const bare = addAccount({ platform: "quota-demo-qiniu" });
const bareId = bare.id ?? "";
check("账号加得起来", bare.ok === true && bareId !== "", bare.message);
const setBare = setProviderKeys(bareId, ["sk-demo-bare", ""]);
check("只写进去一段", setBare.count === 1, String(setBare.count));
check("门户 cookie 那段是空的", pluginFieldOf(bareId, "account") === "", pluginFieldOf(bareId, "account"));
const bareAccount = provider(bareId) as any;
const bareProbe = await qiniuQuotaPlugin.probe(bareAccount);
check("没有门户 cookie → missing", bareProbe.state === "missing", JSON.stringify(bareProbe));
check("没有额度视图", bareProbe.views.length === 0, JSON.stringify(bareProbe.views));

// 地址对不上插件的平台给了两把 key：多的那把没地方去，忽略掉，不报错。
const plain = addAccount({ platform: "quota-demo-none" });
const plainId = plain.id ?? "";
check("账号加得起来", plain.ok === true && plainId !== "", plain.message);
const setPlain = setProviderKeys(plainId, ["sk-demo-plain", "should-not-be-written"]);
check("只写了推理 key", setPlain.count === 1, String(setPlain.count));
check("文案说清了只写了推理 key", setPlain.message.includes("多余的 key 未保存"), setPlain.message);
check("第二把没落到任何地方", pluginFieldOf(plainId, "account") === "", pluginFieldOf(plainId, "account"));


/* ------------------------------------------------------------------ *
 * 额度问哪一台
 *
 * 额度接口的地址是代码里写死的（门户那台）。平台行上写的是「这个平台在跟谁
 * 说话」：用户把地址指到别处时，额度也要问同一台 —— 否则自建/自测端点上的
 * 额度永远问不到，e2e 只能靠改写 fetch 的主机名绕过去。
 * ------------------------------------------------------------------ */

section("额度问哪一台");



// 1. 模板平台：行上的地址就是模板的默认值（推理端点），额度照旧问门户那台。
const templatePortalBefore = portalCalls;
const templateSelfBefore = selfCalls.length;
const templateProbe = await qiniuQuotaPlugin.probe(QINIU_ACCOUNT);
check("模板平台问到额度", templateProbe.state === "ok", JSON.stringify(templateProbe));
check("模板平台问的是门户那台", new URL(lastPortalUrl).host === PORTAL_HOST, lastPortalUrl);
check("模板平台问了一次门户", portalCalls === templatePortalBefore + 1, String(portalCalls - templatePortalBefore));
check("模板平台没去问自建端点", selfCalls.length === templateSelfBefore, String(selfCalls.length));

// 2. 行上的地址是陌生域名：插件不认这一行，额度就是没有 —— 一台都不问，
//    门户与自建端点都干净。这是反证：匹配机制要是没了，这里就该有请求出去。
createOpenPlatform({
  id: "quota-endpoint",
  label: "地址指到陌生域名的平台",
  baseUrl: SELF_HOSTED_BASE,
});
check("陌生地址的平台建得起来", openPlatformOf("quota-endpoint") !== null);
check("陌生地址 → 插件认不出", quotaPluginForBaseUrl(SELF_HOSTED_BASE) === null);
const endpointAccount = addAccount({ platform: "quota-endpoint" });
const endpointId = endpointAccount.id ?? "";
check("账号加得起来", endpointAccount.ok === true && endpointId !== "", endpointAccount.message);
setProviderKeys(endpointId, ["sk-demo-endpoint"]);
const selfBefore = selfCalls.length;
const portalBeforeSelf = portalCalls;
const endpointViews = (openKind?.quotas(provider(endpointId) as any, snapshotWithPlugins({ qiniu: { [endpointId]: OK_PROBE } })) ?? []);
check("陌生地址 → 没有额度视图（快照里有份也不读）", endpointViews.length === 0, JSON.stringify(endpointViews));
check("陌生地址 → 一次门户都没敲", portalCalls === portalBeforeSelf, String(portalCalls - portalBeforeSelf));
check("陌生地址 → 没去碰那个域名", selfCalls.length === selfBefore, String(selfCalls.length - selfBefore));

// 不传 base 的调用点（别处的代码还是这样调）：打的是默认那台，一字不改。
const directBefore = portalCalls;
const direct = await fetchQiniuQuota("fake-portal-cookie=1");
check("不传 base 也能问到", direct.ok === true, JSON.stringify(direct));
check(
  "不传 base 打的是默认门户",
  portalCalls === directBefore + 1 && new URL(lastPortalUrl).host === PORTAL_HOST,
  lastPortalUrl,
);

/* ------------------------------------------------------------------ *
 * 额度真的被拉一次
 *
 * 上面那几节是「快照里有一份，面板读得到」。这一节是另一头：网关真的去问，
 * 问回来的那份真的进了快照。
 * ------------------------------------------------------------------ */

section("额度真的被拉一次");

const { refreshHealthSnapshot, upstreamQuotas } = await import("../../lib/admin/upstreams.ts");
const { peekHealthSnapshot } = await import("../../lib/core/health-cache.ts");

/** 快照里的插件桶：插件 id → 账号 id → 那一份。 */
function pluginBucket(): Record<string, Record<string, unknown>> {
  const data = peekHealthSnapshot<any>()?.data;
  return (data?.plugins ?? {}) as Record<string, Record<string, unknown>>;
}

/** 这个账号在插件桶里有没有份（哪个插件下都算）。 */
function hasPluginEntry(accountId: string): boolean {
  return Object.values(pluginBucket()).some((table) => accountId in table);
}

// 一个插件，问的时候故意炸：问失败不许把整轮带挂。
registerQuotaPlugin({
  id: "boom-plugin",
  label: "会炸的插件",
  baseUrls: ["https://boom.test/v1"],
  fields: [],
  // 插件不该 reject（翻不动的都归 unknown）。这里故意违约：网关不许因此把整轮带挂。
  probe: async () => {
    throw new Error("这个插件故意炸");
  },
});

// 一个插件，两个账号用：这一轮谁能问、谁问不到是测试说了算。
const twoState = { failFor: "" };
registerQuotaPlugin({
  id: "two-accounts",
  label: "两个账号的插件",
  baseUrls: ["https://two.test/v1"],
  fields: [],
  probe: async (account) => {
    if (account.id === twoState.failFor) throw new Error("这一轮这个账号问不到");
    return { state: "ok", views: [], recoverAt: null, message: account.id };
  },
});

// 四种开放平台：地址对上七牛的、地址陌生的、插件会炸的、两个账号同插件的。
createOpenPlatform({
  id: "quota-live",
  label: "额度真被拉的开放平台",
  baseUrl: "https://api.qnaigc.com/v1",
});
createOpenPlatform({
  id: "quota-live-none",
  label: "地址陌生的开放平台",
  baseUrl: "https://example.invalid/v1",
});
createOpenPlatform({
  id: "quota-live-boom",
  label: "插件会炸的开放平台",
  baseUrl: "https://boom.test/v1",
});
createOpenPlatform({
  id: "quota-live-two",
  label: "两个账号的开放平台",
  baseUrl: "https://two.test/v1",
});

const live = addAccount({ platform: "quota-live" });
const liveId = live.id ?? "";
check("开放平台的账号加得起来", live.ok === true && liveId !== "", live.message);
const liveKeys = setProviderKeys(liveId, ["sk-demo-live", "fake-portal-cookie=1"]);
check("两段凭据写进去了", liveKeys.count === 2, liveKeys.message);

// 地址陌生、插件会炸的、两个账号同插件的：后面逐个看。
const noneLive = addAccount({ platform: "quota-live-none" });
const noneLiveId = noneLive.id ?? "";
const boomLive = addAccount({ platform: "quota-live-boom" });
const boomLiveId = boomLive.id ?? "";
const twoA = addAccount({ platform: "quota-live-two" });
const twoAId = twoA.id ?? "";
const twoB = addAccount({ platform: "quota-live-two" });
const twoBId = twoB.id ?? "";
check(
  "三个账号加得起来",
  noneLiveId !== "" && boomLiveId !== "" && twoAId !== "" && twoBId !== "",
  `${noneLiveId} ${boomLiveId} ${twoAId} ${twoBId}`,
);
check("两个账号不是同一个", twoAId !== twoBId, `${twoAId} ${twoBId}`);

// 刷一轮：问到的写进快照，问不到的就不写。
const captured = captureLog({ methods: ["warn"] });
let refreshThrew = false;
try {
  await refreshHealthSnapshot();
} catch {
  refreshThrew = true;
} finally {
  captured.restore();
}
const refreshWarnings = captured.all;
check("刷新不抛", !refreshThrew);

const livePayload = pluginBucket().qiniu?.[liveId] as any;
check("结论被写进插件桶", Boolean(livePayload), JSON.stringify(livePayload));
check("写进去的是 ok", livePayload?.state === "ok", JSON.stringify(livePayload));
check(
  "写进去的带着面板那几行",
  livePayload?.views?.[0]?.credits?.lots?.length === 2,
  JSON.stringify(livePayload?.views),
);
check(
  "凭据表里两段都在",
  credentialsOf(liveId).length === 2,
  JSON.stringify(credentialsOf(liveId).map((r) => [r.kind, r.label])),
);

const liveSnapshot = peekHealthSnapshot<any>()?.data;
const liveViews = openKind?.quotas(provider(liveId) as any, liveSnapshot) ?? [];
check("额度视图读得到", liveViews.length === 1, JSON.stringify(liveViews));
check("剩下的是两个包之和", liveViews[0]?.credits?.remaining === 5000, JSON.stringify(liveViews[0]));

check("地址陌生的账号没有份（没人去问）", !hasPluginEntry(noneLiveId));
check(
  "插件问炸了 → 结论是 unknown（写进去，不冒充没有）",
  (pluginBucket()["boom-plugin"]?.[boomLiveId] as any)?.state === "unknown",
  JSON.stringify(pluginBucket()["boom-plugin"]),
);
check(
  "插件问炸了 → warn 一行，说的是那个账号与那个插件",
  refreshWarnings.some(
    (line) => line.includes(boomLiveId) && line.includes("boom-plugin"),
  ),
  refreshWarnings.join(" / "),
);
check(
  "问炸的账号没把别的平台带挂",
  Boolean(pluginBucket().qiniu?.[liveId]),
  JSON.stringify(pluginBucket().qiniu),
);

// 两个账号同一个插件：这一轮两个都问到了。
check("两个账号都有份", hasPluginEntry(twoAId) && hasPluginEntry(twoBId));
check(
  "两个账号各是各的",
  (pluginBucket()["two-accounts"]?.[twoAId] as any)?.message === twoAId &&
    (pluginBucket()["two-accounts"]?.[twoBId] as any)?.message === twoBId,
  JSON.stringify(pluginBucket()["two-accounts"]),
);

// 下一轮只问得到一个：另一个这一轮问炸了，它那份变成 unknown —— 旧数字不留，
// 也不冒充「问到了」。
twoState.failFor = twoBId;
let mergeThrew = false;
try {
  await upstreamQuotas("quota-live-two", true, true);
} catch {
  mergeThrew = true;
}
check("单平台刷新不抛", !mergeThrew);
const merged = pluginBucket();
check("问到的那个账号还在", Boolean(merged["two-accounts"]?.[twoAId]), JSON.stringify(merged["two-accounts"]));
check(
  "问炸的那个账号，那份变成 unknown",
  (merged["two-accounts"]?.[twoBId] as any)?.state === "unknown",
  JSON.stringify(merged["two-accounts"]?.[twoBId]),
);
// 行上的地址改成陌生域名：这一轮没人去问，两个账号的旧份都该走（与具名桶同语义）。
store().prepare("UPDATE platform SET base_url = ? WHERE id = ?").run("https://strange-two.invalid/v1", "quota-live-two");
await upstreamQuotas("quota-live-two", true, true);
check(
  "地址改陌生 → 两个账号的旧份都没了",
  !hasPluginEntry(twoAId) && !hasPluginEntry(twoBId),
  JSON.stringify(pluginBucket()["two-accounts"]),
);
store().prepare("UPDATE platform SET base_url = ? WHERE id = ?").run("https://two.test/v1", "quota-live-two");
check(
  "别的平台的份没被动",
  Boolean(merged.qiniu?.[liveId]) && Boolean(merged["two-accounts"]?.[twoAId]),
  JSON.stringify(merged),
);

/* ------------------------------------------------------------------ *
 * 插件声明的地盘：baseUrls
 *
 * 插件按平台行的地址认（baseUrls 是它服务的规范推理地址）：地址对上 → 就是
 * 这个插件；对不上 → 没有额度。门户、控制台、钱包的地址由插件自己给 ——
 * 不再看行上的地址。
 * ------------------------------------------------------------------ */

section("插件声明的地盘");

const { SENSENOVA_INFER_BASE } = await import("../../lib/sensenova/config.ts");
const { INTERN_AI_DISCOVERY_API_BASE } = await import("../../lib/intern-ai/config.ts");
const { TOKENRHYTHM_INFER_BASE } = await import("../../lib/tokenrhythm/config.ts");

check(
  "四家插件各自声明了规范推理地址",
  [
    ["qiniu", QINIU_INFER_BASE],
    ["sensenova-pools", SENSENOVA_INFER_BASE],
    ["intern-ai-credits", INTERN_AI_DISCOVERY_API_BASE],
    ["tokenrhythm-wallet", TOKENRHYTHM_INFER_BASE],
  ].every(([id, base]) => quotaPluginOf(String(id))?.baseUrls.includes(String(base)) === true),
  allQuotaPlugins().map((p) => `${p.id}=[${p.baseUrls.join(", ")}]`).join(" "),
);
check(
  "按地址认出的插件 id 与声明的对得上",
  [
    [QINIU_INFER_BASE, "qiniu"],
    [SENSENOVA_INFER_BASE, "sensenova-pools"],
    [INTERN_AI_DISCOVERY_API_BASE, "intern-ai-credits"],
    [TOKENRHYTHM_INFER_BASE, "tokenrhythm-wallet"],
  ].every(([base, id]) => quotaPluginForBaseUrl(String(base))?.id === id),
  "见上一条",
);
check("尾部斜杠不影响匹配", quotaPluginForBaseUrl(`${QINIU_INFER_BASE}/`)?.id === "qiniu");
check("空地址认不出", quotaPluginForBaseUrl("") === null);

finish();
