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
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const DATA_DIR = "/tmp/agentfacade/test-kinds-openai";
process.env.FACADE_DATA_DIR = DATA_DIR;
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { platformModuleOfKind } = await import("../../lib/upstream/platform-module.ts");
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
const openKindRecord = openKind as unknown as Record<string, unknown> | null;
check(
  "它自己不带 dispatch：请求怎么发由组合根挂上的 deliver 说",
  !("dispatch" in (openKindRecord ?? {})) && typeof platformModuleOfKind("openai")?.deliver === "function",
  `${"dispatch" in (openKindRecord ?? {})} / ${typeof platformModuleOfKind("openai")?.deliver}`,
);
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


/* ------------------------------------------------------------------ *
 * 13. 行是权威：kind 的目录读平台那一行
 *
 * 从 test/platform/open-platform-kind.ts 按主体搬来：判据落在 lib/kinds/openai.ts
 * 与它读的那条平台行上，与网关、面板都无关。
 * ------------------------------------------------------------------ */

const { syncPlatformModels } = await import("../../lib/platform/open-platforms.ts");
const { openPlatformCatalogRefreshable } = await import("../../lib/upstream/open-platform-catalog.ts");

section("13. 行是权威");

// 目录现在由平台行说了算（各 kind 的 models() 读它），代码里的表降成「按 id 查
// 元数据」。这一节查的就是那个次序：行说有哪些、什么顺序；表说它们是什么。
//
// 这几行是这一节的前提：生产里它们来自迁移（存量行）或面板，这里直接造。
insertVendorPlatform("qiniu", "qiniu");
insertVendorPlatform("tokenrhythm", "tokenrhythm");
insertVendorPlatform("sensenova", "sensenova");
insertVendorPlatform("intern-ai", "intern-ai");
insertPlatform("qoder", "qoder", "https://qoder-row-ignored.example/v1");

/** 直接写一行平台（kind 按给定值写：这一节要的是「表里那一行长这样」）。 */
function insertPlatform(id: string, kind: string, baseUrl: string): void {
  const now = Date.now();
  store()
    .prepare(
      "INSERT INTO platform (id, label, base_url, models, kind, region, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, '', ?, ?) " +
        "ON CONFLICT(id) DO NOTHING",
    )
    .run(id, id, baseUrl, JSON.stringify({ items: [], traits: {}, fetchedAt: 0 }), kind, now, now);
}

/**
 * 一个最小的账号行：这几家的 models() 只看 kind（只有开放平台那一类看平台行）。
 *
 * 造它而不是真去加一个账号：这一节查的是目录，加账号会顺带写凭据。
 */
function bareRow(platform: string) {
  return {
    id: "0",
    platform,
    kind: openPlatformOf(platform)?.kind ?? "",
    region: "",
    alias: "",
    enabled: true,
    weight: 0,
    policy: "single" as const,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** 直接写行里的目录（不经面板那条路：这一节要的是行本身的样子）。 */
function putRowModels(platform: string, items: string[]): void {
  store()
    .prepare("UPDATE platform SET models = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ items, traits: {}, fetchedAt: 0 }), Date.now(), platform);
}

/** 行里的目录。 */
function rowItems(platform: string): string[] {
  return openPlatformOf(platform)?.models.items ?? [];
}

/** 一个不在表里的平台 id：模板行本该由迁移补出，这是「意料之外」的那一种。 */
const orphanRow = { ...bareRow("qiniu"), platform: "no-such-platform" };

// 一、行是权威。
putRowModels("qiniu", ["only-this-one"]);
const onlyRow = kindOf("openai")!.models(bareRow("qiniu"));
check(
  "qiniu：只返回行里的那一条",
  onlyRow.length === 1 && onlyRow[0]?.id === "only-this-one",
  JSON.stringify(onlyRow.map((m) => m.id)),
);
check(
  "qiniu：displayName 就是 id（元数据表里没有它，不猜一个名字）",
  onlyRow[0]?.displayName === "only-this-one",
  String(onlyRow[0]?.displayName),
);
check(
  "qiniu：报出去的就是行里的那一条",
  onlyRow.map((m) => m.id).join(",") === "only-this-one",
  JSON.stringify(onlyRow.map((m) => m.id)),
);
check(
  "qiniu：元数据表里没有的 id 只给最小形状（能力不编：缺键，不是 false）",
  onlyRow[0]?.contextWindow === undefined &&
    onlyRow[0]?.maxOutputTokens === undefined &&
    !("reasoning" in (onlyRow[0] ?? {})) &&
    !("toolCall" in (onlyRow[0] ?? {})),
  JSON.stringify(onlyRow[0]),
);

// 二、行空即没有。这是本单的判据：空退回代码目录，这一条立刻红。
putRowModels("tokenrhythm", []);
check(
  "tokenrhythm：行空就是没有（不退回代码目录）",
  kindOf("openai")!.models(bareRow("tokenrhythm")).length === 0,
  JSON.stringify(kindOf("openai")!.models(bareRow("tokenrhythm")).map((m) => m.id)),
);
// 行空时它会在上游目录到手后被填上（见下面第八条），不是永久没有 —— 但「现在
// 没有」就是没有，不从代码目录借。
check(
  "tokenrhythm：行空就是空（不靠退回代码目录蒙上去的）",
  kindOf("openai")!.models(bareRow("tokenrhythm")).length === 0,
  JSON.stringify(openPlatformOf("tokenrhythm")?.models),
);

// 三、这一族没有代码目录：行里的 id 报出去就是最小形状（不编能力）。
putRowModels("tokenrhythm", ["relay-model-1"]);
const tokenFromRow = kindOf("openai")!.models(bareRow("tokenrhythm"));
check(
  "tokenrhythm：id 是行里那个",
  tokenFromRow[0]?.id === "relay-model-1",
  String(tokenFromRow[0]?.id),
);
check(
  "tokenrhythm：只有最小形状（没有编出来的能力与窗口）",
  JSON.stringify(tokenFromRow[0]) === JSON.stringify({ id: "relay-model-1", displayName: "relay-model-1" }),
  JSON.stringify(tokenFromRow[0]),
);

// 四、顺序跟着行。
putRowModels("qiniu", ["model-b", "model-a"]);
const orderFromRow = kindOf("openai")!
  .models(bareRow("qiniu"))
  .map((m) => m.id);
check(
  "qiniu：顺序跟着行",
  orderFromRow.join(",") === "model-b,model-a",
  orderFromRow.join(","),
);

// 五、模拟客户端那几家不动：它们的模型口径是逆推加实测来的，以代码为准。
//
// 造一行同名的平台（目录里写着别的），它们的 models() 也不许读它。
putRowModels("qoder", ["row-should-be-ignored"]);
const { qoderCatalogModels } = await import("../../lib/catalog/catalog-models.ts");
const { qoderModelsForRegion } = await import("../../lib/qoder/models.ts");
const { regionOf: qoderRegionOf } = await import("../../lib/qoder/auth.ts");
const qoderRow = { ...bareRow("qoder"), id: "qoder" };
const qoderIds = kindOf("qoder")!
  .models(qoderRow)
  .map((m) => m.id);
const codeQoderIds = qoderCatalogModels(qoderModelsForRegion(qoderRegionOf("qoder"))).map(
  (m) => m.id,
);
check(
  "qoder：目录还是代码那一份（与改动前逐条一致）",
  qoderIds.join(",") === codeQoderIds.join(","),
  `${qoderIds.join(",")} / ${codeQoderIds.join(",")}`,
);
check(
  "qoder：行里的目录没被读（多一个模型都不行）",
  !qoderIds.includes("row-should-be-ignored"),
  qoderIds.join(","),
);

// 六、行读不到：没有目录。方言族的目录只有上游那一份，代码里没有第二份。
const orphanIds = kindOf("openai")!
  .models(orphanRow)
  .map((m) => m.id);
check(
  "行读不到：没有目录（不拿代码里的目录顶）",
  orphanIds.length === 0,
  orphanIds.join(","),
);

// 七、同步的那条路、拉取时刻与幂等。
//
// 上游目录到手以后写平台行的那条路（lib/router/catalog-cache.ts）没有闸门：
// 方言族的目录归上游，拿到就写。老库里那一列（models_auto）留着，但没有人
// 读它 —— 判据只有平台的族。

/** 把老库里那一列翻一下：证明没有人读它。 */
function setRowAuto(platform: string, auto: boolean): void {
  store().prepare("UPDATE platform SET models_auto = ? WHERE id = ?").run(auto ? 1 : 0, platform);
}

const safety = createOpenPlatform({
  id: "gate-probe",
  label: "Gate Probe",
  baseUrl: "https://gate-probe.example/v1",
});
check("闸门那行的平台建得起来", safety.ok === true, safety.message);
putRowModels("gate-probe", ["code-pick-1"]);
setRowAuto("gate-probe", false);
syncPlatformModels("gate-probe", ["upstream-1", "upstream-2"]);
check(
  "那一列写着 0：同步照样写（判据不是那一列）",
  rowItems("gate-probe").join(",") === "upstream-1,upstream-2",
  JSON.stringify(openPlatformOf("gate-probe")?.models),
);
check(
  "那一列写着 0：也照旧说要去拉目录",
  openPlatformCatalogRefreshable(openPlatformOf("gate-probe")!) === true,
  JSON.stringify(openPlatformOf("gate-probe")?.models),
);
setRowAuto("gate-probe", true);

// 代码里不再有按厂商写死的名单：加一家平台不需要动 store（模板表加一条就行）。
// 只查那一句真删干净了 —— 判据从此只存在库里（models_auto 那一列）。
// store 也拆成了门面 + lib/store/ 分片，按整个 store 模块搜，不认文件位置。
const storeDir = path.join(import.meta.dirname, "../..", "lib", "store");
const storeSource = [
  ...fs.existsSync(storeDir)
    ? fs.readdirSync(storeDir, { recursive: true })
        .filter((f) => String(f).endsWith(".ts"))
        .map((f) => path.join(storeDir, String(f)))
    : [],
].map((f) => fs.readFileSync(f, "utf8")).join("\n");
check(
  "store 模块里没有按 kind 写死的目录名单",
  !storeSource.includes("UPSTREAM_CATALOG_KINDS"),
  storeSource.split("\n").filter((line) => line.includes("UPSTREAM_CATALOG_KINDS")).join(" | "),
);

// 行空的时候：kind 报空（目录只有上游那一份），上游答了就填上。
putRowModels("sensenova", []);
setRowAuto("sensenova", true);
check(
  "行空的目录：kind 报空",
  kindOf("openai")!.models(bareRow("sensenova")).length === 0,
  String(kindOf("openai")!.models(bareRow("sensenova")).length),
);
syncPlatformModels("sensenova", ["sense-new"]);
check(
  "上游答了就填上",
  rowItems("sensenova").join(",") === "sense-new",
  JSON.stringify(openPlatformOf("sensenova")?.models),
);

// 同步函数对每一行都一样 —— 上面那条不是「同步什么都不写」蒙过去的。
putRowModels("intern-ai", []);
setRowAuto("intern-ai", true);
syncPlatformModels("intern-ai", ["intern-new"]);
check(
  "同步写进去了",
  rowItems("intern-ai").join(",") === "intern-new",
  JSON.stringify(openPlatformOf("intern-ai")?.models),
);

// 同步也要记「上次拉取的时刻」：0 是「没拉过」，面板照它显示「上次拉取」。
// 刚拉回来的目录不能还说没拉过。
const syncedAt = openPlatformOf("intern-ai")?.models.fetchedAt ?? 0;
check(
  "同步之后 fetchedAt 是刚才（不是 0）",
  syncedAt > 0 && Date.now() - syncedAt < 60_000,
  `${syncedAt} / ${Date.now()}`,
);

// 幂等：目录没变不动 updated_at（那是「最后修改」），但「上次拉取」还是要跟着
// 往前挪 —— 两件事。
const internUpdatedAt = openPlatformOf("intern-ai")?.updatedAt ?? 0;
await new Promise((resolve) => setTimeout(resolve, 5));
syncPlatformModels("intern-ai", ["intern-new"]);
check(
  "同步是幂等的：目录没变就不动 updated_at",
  (openPlatformOf("intern-ai")?.updatedAt ?? 0) === internUpdatedAt,
  `${openPlatformOf("intern-ai")?.updatedAt} / ${internUpdatedAt}`,
);
check(
  "同步是幂等的：拉取时刻仍然跟着往前挪",
  (openPlatformOf("intern-ai")?.models.fetchedAt ?? 0) > syncedAt,
  `${openPlatformOf("intern-ai")?.models.fetchedAt} / ${syncedAt}`,
);

// 老库里那一列写着 0 的那一行：同步照样写（那一列没有人读）。
setRowAuto("intern-ai", false);
syncPlatformModels("intern-ai", ["intern-should-not-land"]);
check(
  "那一列写着 0：同步照样写",
  rowItems("intern-ai").join(",") === "intern-should-not-land",
  JSON.stringify(openPlatformOf("intern-ai")?.models),
);
setRowAuto("intern-ai", true);

// 方言族的厂商行：一样从上游拉，一样写进行里。
putRowModels("qiniu", []);
setRowAuto("qiniu", false);
syncPlatformModels("qiniu", ["qiniu-upstream-1"]);
check(
  "方言族的厂商行：上游那份写进行里",
  rowItems("qiniu").join(",") === "qiniu-upstream-1",
  JSON.stringify(openPlatformOf("qiniu")?.models),
);

/* ------------------------------------------------------------------ *
 * 人工元数据：发布目录的最后一道覆盖
 * ------------------------------------------------------------------ */

// 开放平台的目录从平台那一行来（catalogModelsFromRow），模板平台的从代码表来；
// 人工写的那一层两者都不是 —— 它是注册表在目录出口上加的一层，两条出口都得走
// 得到它。这一节查的正是「表里那一行说了算」这条出口。
const OVER = "override-probe";
insertPlatform(OVER, "openai", "https://probe.example");
putRowModels(OVER, ["row-one", "row-two"]);
const { upsertModelOverrides, deleteModelOverride, listModelOverrides } = await import(
  "../../lib/catalog/model-overrides.ts"
);
/** 写入口是按 id 覆盖、不替人删；这一节要的是「换成这一份」，所以先删干净。 */
const replaceModelOverrides = (platform: string, rows: { id: string; [key: string]: unknown }[]) => {
  for (const row of listModelOverrides(platform)) deleteModelOverride(platform, row.id);
  return upsertModelOverrides(platform, rows as never);
};
const rowBefore = kindOf("openai")!.models(bareRow(OVER));
check(
  "开放平台：行里的目录就是发布的目录",
  rowBefore.map((m) => m.id).join(",") === "row-one,row-two",
  rowBefore.map((m) => m.id).join(","),
);

replaceModelOverrides(OVER, [{ id: "row-one", displayName: "改过的名字", contextWindow: 32768 }]);
const rowAfter = kindOf("openai")!.models(bareRow(OVER));
check("开放平台：人工写的名字盖上了", rowAfter[0]?.displayName === "改过的名字", JSON.stringify(rowAfter[0]));
check("开放平台：人工写的上下文盖上了", rowAfter[0]?.contextWindow === 32768, JSON.stringify(rowAfter[0]));
check(
  "开放平台：没写的那几格不凭空长出来",
  JSON.stringify(rowAfter[0]) === JSON.stringify({ id: "row-one", displayName: "改过的名字", contextWindow: 32768 }),
  JSON.stringify(rowAfter[0]),
);
check("开放平台：没被写的那一条一动不动", JSON.stringify(rowAfter[1]) === JSON.stringify(rowBefore[1]), JSON.stringify(rowAfter[1]));

replaceModelOverrides(OVER, [{ id: "row-three", displayName: "人工加的" }]);
check(
  "开放平台：人工加的模型在末尾",
  kindOf("openai")!
    .models(bareRow(OVER))
    .map((m) => m.id)
    .join(",") === "row-one,row-two,row-three",
  kindOf("openai")!
    .models(bareRow(OVER))
    .map((m) => m.id)
    .join(","),
);
check(
  "开放平台：人工条目不在时不会出现在别的平台上",
  kindOf("openai")!
    .models(bareRow("sensenova"))
    .every((m) => m.id !== "row-three"),
);

replaceModelOverrides(OVER, []);
check(
  "开放平台：清空之后逐字段回到行里的目录",
  JSON.stringify(kindOf("openai")!.models(bareRow(OVER))) === JSON.stringify(rowBefore),
  JSON.stringify(kindOf("openai")!.models(bareRow(OVER))),
);
finish();
