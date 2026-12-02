// test/kinds/openai.ts — openai 种类怎么把额度插件的结论读成面板上的额度视图。
//
//   node --experimental-strip-types test/kinds/openai.ts
//
// 离线：门户是假上游（globalThis.fetch 在这里被换掉），凭据是编的，数据库是
// 临时目录。没有任何一次请求出机器。
//
// 分工：插件注册表与凭据那一段在 test/core/quota-plugins.ts；七牛插件自己的行为
// 在 test/qiniu/quota-plugin.ts。这里只管这一族种类：它按平台行的地址认插件，
// 再把快照里那一份读成额度视图。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";

import { check, section, finish } from "../shared/harness.ts";

const DATA_DIR = "/tmp/agentfacade/test-kinds-openai";
process.env.FACADE_DATA_DIR = DATA_DIR;
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { qiniuQuotaPlugin } = await import("../../lib/qiniu/quota-plugin.ts");
const { QINIU_ACCOUNT_FIELD } = await import("../../lib/qiniu/account.ts");
const { QINIU_INFER_BASE } = await import("../../lib/qiniu/config.ts");
const { writeOpenPlatformKey } = await import("../../lib/upstream/open-platform-credentials.ts");
const { writePluginField } = await import("../../lib/core/quota-plugin-credentials.ts");
const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { store } = await import("../../lib/store/index.ts");
const { refreshHealthSnapshot } = await import("../../lib/admin/upstreams.ts");
const { peekHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");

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

/** 门户的主机：额度插件问的就是这一台。 */
const PORTAL_HOST = "portal.qiniu.com";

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
 * 厂商平台那一行：插件按这一行的地址认
 * ------------------------------------------------------------------ */

// 行上的地址写死成这一类的默认地址（值取自常量）：「行上的地址 == 默认地址
// → 额度问插件自己那台」那条要的就是这个前提。迁移后 kind 是 openai。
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
writeOpenPlatformKey(QINIU_ACCOUNT.id, "fake-key");
writePluginField(QINIU_ACCOUNT.id, QINIU_ACCOUNT_FIELD, "fake-cookie=1");

const probed = await qiniuQuotaPlugin.probe(QINIU_ACCOUNT);
const pluginViews = probed.views;
/** 快照里存的那一份：问回来的结论。 */
const OK_PROBE = { state: probed.state, views: probed.views, recoverAt: probed.recoverAt, message: probed.message };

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

/* ------------------------------------------------------------------ *
 * 额度真的被拉一次：面板读回来的那一份
 * ------------------------------------------------------------------ */

section("额度真的被拉一次");

createOpenPlatform({
  id: "quota-live",
  label: "额度真被拉的开放平台",
  baseUrl: "https://api.qnaigc.com/v1",
});
const live = addAccount({ platform: "quota-live" });
const liveId = live.id ?? "";
setProviderKeys(liveId, ["sk-demo-live", "fake-portal-cookie=1"]);

await refreshHealthSnapshot();

const liveSnapshot = peekHealthSnapshot<any>()?.data;
const liveViews = openKind?.quotas(provider(liveId) as any, liveSnapshot) ?? [];
check("额度视图读得到", liveViews.length === 1, JSON.stringify(liveViews));
check("剩下的是两个包之和", liveViews[0]?.credits?.remaining === 5000, JSON.stringify(liveViews[0]));

finish();
