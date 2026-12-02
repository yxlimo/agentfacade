// test/core/quota-plugins.ts — 额度插件的底座：注册表、插件要的那几段凭据、刷新那一轮。
//
//   node --experimental-strip-types test/core/quota-plugins.ts
//
// 离线：门户是假上游（globalThis.fetch 在这里被换掉），凭据是编的，数据库是
// 临时目录。没有任何一次请求出机器。
//
// 分工：七牛插件自己的行为在 test/qiniu/quota-plugin.ts；openai 种类怎么把插件
// 的结论读成额度视图在 test/kinds/openai.ts。这里只管底座：谁登记了插件、
// 凭据的那一段存在哪、刷新那一轮怎么把结论写进快照。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";

import { check, section, finish } from "../shared/harness.ts";
import { captureLog } from "../shared/log-capture.ts";

const DATA_DIR = "/tmp/agentfacade/test-quota-plugins";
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
const { qiniuQuotaPlugin } = await import("../../lib/qiniu/quota-plugin.ts");
const { pluginFieldOf, writePluginField } = await import("../../lib/core/quota-plugin-credentials.ts");
const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { credentialsOf } = await import("../../lib/admin/accounts.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { store } = await import("../../lib/store/index.ts");
const { refreshHealthSnapshot, upstreamQuotas } = await import("../../lib/admin/upstreams.ts");
const { peekHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { CredentialState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

/* ------------------------------------------------------------------ *
 * 门户的回答（形状照真的那样，值是编的）
 * ------------------------------------------------------------------ */

/**
 * 门户答什么。刷新那一轮里，开放平台的账号要问的就是这一台。
 */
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

/** 门户的主机：额度插件问的就是这一台。 */
const PORTAL_HOST = "portal.qiniu.com";
/** 门户这一台：刷新那一轮里，开放平台的账号要问的就是它。 */

/**
 * 假上游：只认门户这一台。
 *
 * 别的地址一律当作出错 —— 一次请求都不许出机器。
 */
globalThis.fetch = (async (input: Request | string) => {
  const url = String(typeof input === "string" ? input : (input?.url ?? ""));
  const host = new URL(url).host;
  if (host === PORTAL_HOST) {
    return new Response(JSON.stringify(OVERVIEW), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  throw new Error(`这个测试只认假门户：${url}`);
}) as typeof fetch;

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
 * 插件怎么被认出来
 * ------------------------------------------------------------------ */

section("插件怎么被认出来");

// 地址对上七牛的规范推理地址 → 插件就是七牛那家；陌生地址 → 没有额度。
check("地址对上 → 认出七牛的插件", quotaPluginForBaseUrl("https://api.qnaigc.com/v1")?.id === "qiniu");
check("陌生地址 → 没有插件（不是「没配好」）", quotaPluginForBaseUrl("https://example.invalid/v1") === null);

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

// 端到端：开放平台的账号装得下插件要的那一段。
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

// 地址对不上插件的平台给了两把 key：多的那把没地方去，忽略掉，不报错。
createOpenPlatform({ id: "quota-demo-none", label: "没有额度的开放平台", baseUrl: "https://example.invalid/v1" });
const plain = addAccount({ platform: "quota-demo-none" });
const plainId = plain.id ?? "";
check("账号加得起来", plain.ok === true && plainId !== "", plain.message);
const setPlain = setProviderKeys(plainId, ["sk-demo-plain", "should-not-be-written"]);
check("只写了推理 key", setPlain.count === 1, String(setPlain.count));
check("文案说清了只写了推理 key", setPlain.message.includes("多余的 key 未保存"), setPlain.message);
check("第二把没落到任何地方", pluginFieldOf(plainId, "account") === "", pluginFieldOf(plainId, "account"));

/* ------------------------------------------------------------------ *
 * 额度真的被拉一次
 *
 * 上面那几节是「快照里有一份，面板读得到」。这一节是另一头：网关真的去问，
 * 问回来的那份真的进了快照。
 * ------------------------------------------------------------------ */

section("额度真的被拉一次");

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

const { QINIU_INFER_BASE } = await import("../../lib/qiniu/config.ts");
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
