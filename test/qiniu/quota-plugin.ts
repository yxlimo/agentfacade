// test/qiniu/quota-plugin.ts — 七牛云的额度插件：问哪一台、问回来的那一份是什么形状。
//
//   node --experimental-strip-types test/qiniu/quota-plugin.ts
//
// 离线：门户是假上游（globalThis.fetch 在这里被换掉），凭据是编的，数据库是
// 临时目录。没有任何一次请求出机器。
//
// 分工：插件注册表与凭据那一段在 test/core/quota-plugins.ts；openai 种类怎么把
// 插件的结论读成额度视图在 test/kinds/openai.ts。这里只管七牛这一家。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";

import { check, section, finish } from "../shared/harness.ts";

const DATA_DIR = "/tmp/agentfacade/test-qiniu-quota-plugin";
process.env.FACADE_DATA_DIR = DATA_DIR;
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugin-registry.ts");
// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { parseRespackOverview, fetchQiniuQuota } = await import("../../lib/qiniu/quota.ts");
const { qiniuQuotaPlugin } = await import("../../lib/qiniu/quota-plugin.ts");
const { qiniuAccountId, QINIU_ACCOUNT_FIELD } = await import("../../lib/qiniu/account.ts");
const { QINIU_INFER_BASE } = await import("../../lib/qiniu/config.ts");
const { writeOpenPlatformKey } = await import("../../lib/upstream/open-platform-credentials.ts");
const { writePluginField } = await import("../../lib/core/quota-plugin-credentials.ts");
const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");

/** 一份健康快照：只有插件那一段。 */
function snapshotWithPlugins(plugins: Record<string, Record<string, unknown>>): any {
  return { plugins };
}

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
 * 开放平台的账号：插件读得到的那一段凭据
 * ------------------------------------------------------------------ */

section("开放平台账号上的插件");

// 端到端：开放平台的账号装得下插件要的那一段，额度也真读得到。
createOpenPlatform({
  id: "quota-demo-qiniu",
  label: "带七牛额度的开放平台",
  // 地址是七牛的规范推理地址：插件按它认出来，门户 cookie 那一段才有入口。
  baseUrl: "https://api.qnaigc.com/v1",
});
const e2e = addAccount({ platform: "quota-demo-qiniu" });
const e2eId = e2e.id ?? "";
setProviderKeys(e2eId, ["sk-demo-inference", "fake-portal-cookie=1"]);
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
const bare = addAccount({ platform: "quota-demo-qiniu" });
const bareId = bare.id ?? "";
setProviderKeys(bareId, ["sk-demo-bare", ""]);
const bareAccount = provider(bareId) as any;
const bareProbe = await qiniuQuotaPlugin.probe(bareAccount);
check("没有门户 cookie → missing", bareProbe.state === "missing", JSON.stringify(bareProbe));
check("没有额度视图", bareProbe.views.length === 0, JSON.stringify(bareProbe.views));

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
const openKind = kindOf("openai");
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

finish();
