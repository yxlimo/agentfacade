// test/sensenova/quota-plugin.ts — SenseNova 的额度插件：问得到、问不到、以及问哪一台。
//
//   node --experimental-strip-types test/sensenova/quota-plugin.ts
//
// 离线：上游是假的（globalThis.fetch 在这里被换掉），凭据是编的，数据库是临时目录。
// 一次请求都不出机器。
//
// 三件事：
//   1. 面板读的那一份结论是怎么来的：probe() 问一次得到结论，把结论放进插件桶，
//      再用 kindOf(...).quotas() 读出来，逐字段对一遍 —— 两边同时漂的话，
//      「一样」是查不出来的，所以每条都另外钉住具体的数；
//   2. 上游各种回法分别是什么结论（ok / no_quota / unauthorized / rate_limited /
//      unknown / missing）；
//   3. 额度问哪一台：行上的地址被用户改到别处时怎么办。
//
// 插件底座（注册表、凭据那几格、按地址认插件）不在这里：那是 test/core/quota-plugins.ts。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-sensenova-quota-plugin-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, provider } = await import("../../lib/platform/providers.ts");
// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { senseNovaPoolsPlugin, senseNovaPoolsViews } = await import("../../lib/sensenova/quota-plugin.ts");
const { saveSession, clearSession, loadSession } = await import("../../lib/sensenova/auth.ts");
const { consoleApi } = await import("../../lib/sensenova/platform.ts");
const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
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

const NOW = Date.now();
const HOUR = 3600_000;

/* ------------------------------------------------------------------ *
 * 上游的答复（形状照真的那样，值是编的）
 * ------------------------------------------------------------------ */

/** SenseNova 的积分池：一个通用池（有活动积分）+ 一个专属池。 */
const SENSE_POOLS_RAW = {
  plan: { id: "free", name: "Free Plan", type: "TOKEN_PLAN_PLAN_TYPE_FREE" },
  pools: [
    {
      id: "pool_general",
      name: "通用积分池",
      model_ids: ["deepseek-v4-flash", "sensenova-6.8-flash-lite"],
      window_5h: {
        limit: "60000",
        used: "1000",
        remaining: "59000",
        reset_at: String(Math.floor((NOW + HOUR) / 1000)),
      },
      window_7d: {
        limit: "600000",
        used: "10000",
        remaining: "590000",
        reset_at: String(Math.floor((NOW + 7 * 24 * HOUR) / 1000)),
      },
      grant_balance: "5000",
      nearest_grant_expiry: String(Math.floor((NOW + 30 * 24 * HOUR) / 1000)),
      nearest_grant_expiring_balance: "1200",
      pool_type: "default",
    },
    {
      id: "pool_lite",
      name: "Flash-Lite积分池",
      model_ids: ["sensenova-6.8-flash-lite"],
      window_5h: {
        limit: "60000",
        used: "0",
        remaining: "60000",
        reset_at: String(Math.floor((NOW + HOUR) / 1000)),
      },
      window_7d: {
        limit: "600000",
        used: "0",
        remaining: "600000",
        reset_at: String(Math.floor((NOW + 7 * 24 * HOUR) / 1000)),
      },
      grant_balance: "0",
      nearest_grant_expiry: "0",
      nearest_grant_expiring_balance: "0",
      pool_type: "dedicated",
    },
  ],
};

/** 两个池子都空了。 */
const SENSE_POOLS_DRAINED_RAW = {
  ...SENSE_POOLS_RAW,
  pools: SENSE_POOLS_RAW.pools.map((pool) => ({
    ...pool,
    window_5h: { ...pool.window_5h, remaining: "0" },
    window_7d: { ...pool.window_7d, remaining: "0" },
    grant_balance: "0",
  })),
};

/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

/** 这一轮怎么答：ok / drained / 401 / 403 / 429 / 500 / net。 */
const mode: Record<string, string> = { sensenova: "ok" };
/** 假上游被问了几次（`missing` 不该去问）。 */
const calls: Record<string, number> = { sensenova: 0 };
/** 假上游收到的每一个地址（看主机与路径）。 */
const asked: string[] = [];

function answer(body: unknown): Response {
  switch (mode.sensenova) {
    case "401":
      return new Response("{}", { status: 401 });
    case "403":
      return new Response("{}", { status: 403 });
    case "429":
      return new Response(JSON.stringify({ message: "slow down" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "42" },
      });
    case "500":
      return new Response(JSON.stringify({ message: "boom" }), { status: 500 });
    case "net":
      throw new TypeError("fetch failed");
    default:
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
}

globalThis.fetch = (async (input: Request | string) => {
  const url = String(typeof input === "string" ? input : (input?.url ?? ""));
  asked.push(url);
  const route = new URL(url).pathname;
  if (route.endsWith("/lite/console/v1/tokenplan/pool-usage")) {
    calls.sensenova++;
    const drained = mode.sensenova === "drained";
    return answer(drained ? SENSE_POOLS_DRAINED_RAW : SENSE_POOLS_RAW);
  }
  throw new Error(`这个测试只认假上游：${url}`);
}) as typeof fetch;

/* ------------------------------------------------------------------ *
 * 账号行与凭据（编的）
 * ------------------------------------------------------------------ */

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造。地址取这一类的默认地址（额度请求认得「行上的地址还是默认那台」，
// 额度插件也按行上的地址认）。
insertVendorPlatform("sensenova", "sensenova");

function accountOf(platform: string, alias: string): { row: string } {
  const made = addAccount({ platform, alias });
  if (!made.ok) throw new Error(made.message);
  return { row: made.id as string };
}

const senseAccount = accountOf("sensenova", "SenseNova 插件测试账号");
const senseRow = provider(senseAccount.row)!;

/** 一组额度，去掉两个「这一条是谁的」id。 */
function stripIds(views: any[]): any[] {
  return views.map(({ upstreamId: _upstreamId, accountId: _accountId, ...rest }) => rest);
}

/** 快照里那一家的一份额度：插件 id → 账号 id → 那一次的结论（与 refreshOne 存的位置一样）。 */
function snapshotWithProbe(pluginId: string, accountId: string, probe: unknown): any {
  return { plugins: { [pluginId]: { [accountId]: probe } } };
}

function senseSession(accountId: string = senseRow.id): void {
  saveSession(
    {
      cookie: "oauth2=cookie",
      accessToken: "access-token-for-test",
      refreshToken: "refresh-token-for-test",
      expiresAtMs: Date.now() + HOUR,
      obtainedAtMs: Date.now(),
      username: "tester",
    },
    accountId,
  );
}

/* ------------------------------------------------------------------ *
 * SenseNova 的额度
 * ------------------------------------------------------------------ */

section("SenseNova 的积分池");

senseSession();
mode.sensenova = "ok";
const senseOK = await senseNovaPoolsPlugin.probe(senseRow);
check("问到了 → ok", senseOK.state === "ok", JSON.stringify(senseOK));
check("问了一次控制台", calls.sensenova === 1, String(calls.sensenova));
check("报一个额度", senseOK.views.length === 1, JSON.stringify(senseOK.views));
check(
  "活动积分是两池之和（只有通用池有）",
  senseOK.views[0]?.credits?.remaining === 5000,
  String(senseOK.views[0]?.credits?.remaining),
);
check("两个池子各报一个窗口", senseOK.views[0]?.tokenPlan?.windows?.length === 2, JSON.stringify(senseOK.views[0]?.tokenPlan));
check("没有到期时刻也算 ok", senseOK.recoverAt === null, String(senseOK.recoverAt));

// 口径没变：插件桶里那一份经 kind 出来还是这些数。
const senseSnapshot = snapshotWithProbe(senseNovaPoolsPlugin.id, senseRow.id, senseOK);
const senseKindViews = kindOf("openai")!.quotas(senseRow, senseSnapshot);
// 两个 id 不比：插件那一份的 upstreamId 是它当时挂的那个 id，kind 读的时候一律
// 按当前账号行写（upstreamId = 平台、accountId = 账号），面板靠它们分组。
check(
  "插件那一份经 kind 出来与 probe 逐字段相同（两个 id 除外）",
  same(stripIds(senseKindViews), stripIds(senseOK.views)),
  JSON.stringify(senseKindViews),
);
check(
  "kind 把 upstreamId 写成平台、accountId 写成账号",
  senseKindViews[0]?.upstreamId === senseRow.platform && senseKindViews[0]?.accountId === senseRow.id,
  `${senseKindViews[0]?.upstreamId} / ${senseKindViews[0]?.accountId}`,
);
check(
  "活动积分还是 5000、两个窗口",
  senseKindViews[0]?.credits?.remaining === 5000 && senseKindViews[0]?.tokenPlan?.windows?.length === 2,
  JSON.stringify(senseKindViews[0]),
);
check("ok 不算见底", kindOf("openai")!.outOfCredits(senseRow, senseSnapshot) === false);
check("ok 没有恢复时刻", (kindOf("openai")!.recoverAt?.(senseRow, senseSnapshot) ?? null) === null);

mode.sensenova = "drained";
const senseDrained = await senseNovaPoolsPlugin.probe(senseRow);
check("两个池子都空了 → no_quota", senseDrained.state === "no_quota", JSON.stringify(senseDrained));
check("见底不给数字（面板上只有那句话）", senseDrained.views.length === 0, JSON.stringify(senseDrained.views));
check("见底有恢复时刻", typeof senseDrained.recoverAt === "number", String(senseDrained.recoverAt));
check(
  "恢复时刻取见底窗口里最晚的那个重置点（7 天窗口）",
  Math.abs((senseDrained.recoverAt ?? 0) - (NOW + 7 * 24 * HOUR)) < 5000,
  String(senseDrained.recoverAt),
);
check("见底那句话说了用尽", senseDrained.message.includes("用尽"), senseDrained.message);
const senseDrainedSnapshot = snapshotWithProbe(senseNovaPoolsPlugin.id, senseRow.id, senseDrained);
check("见底的结论 → kind 也说见底", kindOf("openai")!.outOfCredits(senseRow, senseDrainedSnapshot) === true);
check(
  "见底的恢复时刻照结论",
  (kindOf("openai")!.recoverAt?.(senseRow, senseDrainedSnapshot) ?? null) === senseDrained.recoverAt,
  String(senseDrained.recoverAt),
);

mode.sensenova = "401";
const senseUnauthorized = await senseNovaPoolsPlugin.probe(senseRow);
check("401 → unauthorized", senseUnauthorized.state === "unauthorized", JSON.stringify(senseUnauthorized));
check("401 不给数字", senseUnauthorized.views.length === 0);

mode.sensenova = "403";
const senseForbidden = await senseNovaPoolsPlugin.probe(senseRow);
check("403 → unauthorized", senseForbidden.state === "unauthorized", JSON.stringify(senseForbidden));

senseSession();
mode.sensenova = "429";
const senseRate = await senseNovaPoolsPlugin.probe(senseRow);
check("429 → rate_limited", senseRate.state === "rate_limited", JSON.stringify(senseRate));
check(
  "429 的恢复时刻按 retry-after 换算（42 秒）",
  typeof senseRate.recoverAt === "number" && Math.abs(senseRate.recoverAt - (Date.now() + 42_000)) < 5000,
  String(senseRate.recoverAt),
);

mode.sensenova = "500";
const senseUnknown = await senseNovaPoolsPlugin.probe(senseRow);
check("500 → unknown", senseUnknown.state === "unknown", JSON.stringify(senseUnknown));
check("unknown 的那句话写了是哪一种（HTTP 500）", senseUnknown.message.includes("500"), senseUnknown.message);

mode.sensenova = "net";
const senseNet = await senseNovaPoolsPlugin.probe(senseRow);
check("连不上 → unknown", senseNet.state === "unknown", JSON.stringify(senseNet));
check("连不上的那句话说了连不上", senseNet.message.includes("连不上"), senseNet.message);

mode.sensenova = "ok";
clearSession(senseRow.id);
const senseNoBefore = calls.sensenova;
const senseMissing = await senseNovaPoolsPlugin.probe(senseRow);
check("没有会话 → missing", senseMissing.state === "missing", JSON.stringify(senseMissing));
check("没有会话就不去问", calls.sensenova === senseNoBefore, String(calls.sensenova));

/* ------------------------------------------------------------------ *
 * 面板读的那一份：两种积分分开
 * ------------------------------------------------------------------ */

section("SenseNova 的积分池（面板读的那一份）");

// 注册表里的那一条：注册发生在 lib/kinds.ts（import 即注册）。
// 迁移后 SenseNova 那行的 kind 是 openai：额度读的是平台行指名的插件快照
// （quota_plugin = sensenova-pools），kind 注册表里那条 openai 就是这条链。
const senseNova = kindOf("openai");

const poolUsage = {
  plan: { id: "free", name: "Free Plan", type: "TOKEN_PLAN_PLAN_TYPE_FREE" },
  pools: [
    {
      id: "pool_general",
      name: "通用积分池",
      kind: "general",
      poolType: "default",
      modelIds: ["deepseek-v4-flash"],
      window5h: { limit: 60000, used: 0, remaining: 60000, resetAt: 1792925487 },
      window7d: { limit: 600000, used: 11375.108, remaining: 588624.892, resetAt: 1793163087 },
      grantBalance: 140850.1824,
      nearestGrantExpiry: 1794567600,
      nearestGrantExpiringBalance: 13436.7656,
    },
    {
      id: "pool_lite",
      name: "Flash-Lite积分池",
      kind: "dedicated",
      poolType: "dedicated",
      modelIds: ["sensenova-6.8-flash-lite"],
      window5h: { limit: 60000, used: 0, remaining: 60000, resetAt: 1792925487 },
      window7d: { limit: 600000, used: 1652.5404, remaining: 598347.4596, resetAt: 1793163087 },
      grantBalance: 0,
      nearestGrantExpiry: 0,
      nearestGrantExpiringBalance: 0,
    },
  ],
};

// 额度是插件问回来的那一份结论：面板读的是快照的插件桶（插件 id → 账号 id）。
// 这里用插件自己的翻译函数把答复摆成那一份 —— 与网关真跑一轮的结果同一个形状，
// 下面的数字断言才是对着真口径的。
const SENSE_ROW = {
  id: "sensenova",
  platform: "sensenova",
  kind: "openai",
  alias: "",
  region: "",
  enabled: true,
  weight: 100,
  policy: "single",
  createdAt: 0,
  updatedAt: 0,
} as any;
const senseReadoutSnapshot = {
  plugins: {
    "sensenova-pools": {
      [SENSE_ROW.id]: {
        state: "ok",
        views: senseNovaPoolsViews(SENSE_ROW, poolUsage as any),
        recoverAt: null,
        message: "",
      },
    },
  },
} as any;

const quotas = senseNova?.quotas?.(SENSE_ROW, senseReadoutSnapshot) ?? [];

const quota = quotas[0];
check("有额度", quota !== undefined, JSON.stringify(quotas));
check(
  "活动积分只剩通用池那一笔",
  quota?.credits?.lots?.length === 1,
  JSON.stringify(quota?.credits?.lots?.map((l) => [l.sourceLabel, l.remaining])),
);
check(
  "活动积分的数是 grant_balance，不是混在一起的总数",
  quota?.credits?.lots?.[0]?.remaining === 140850.1824,
  String(quota?.credits?.lots?.[0]?.remaining),
);
check(
  "活动积分的到期日是 30 天后",
  quota?.credits?.lots?.[0]?.expiresAt === 1794567600 * 1000,
  String(quota?.credits?.lots?.[0]?.expiresAt),
);
check(
  "积分总额就是活动积分之和",
  quota?.credits?.remaining === 140850.1824,
  String(quota?.credits?.remaining),
);
check(
  "周期积分报成套餐额度：每个池子一个窗口",
  quota?.tokenPlan?.windows?.length === 2,
  JSON.stringify(quota?.tokenPlan?.windows?.map((w) => w.label)),
);
check(
  "5 小时窗口的百分比是 remaining / limit",
  quota?.tokenPlan?.windows?.[0]?.intervalPercent === 100,
  String(quota?.tokenPlan?.windows?.[0]?.intervalPercent),
);
check(
  "7 天窗口的百分比是 remaining / limit",
  quota?.tokenPlan?.windows?.[0]?.weeklyPercent === 98,
  String(quota?.tokenPlan?.windows?.[0]?.weeklyPercent),
);
check(
  "窗口的重置时刻是 unix 毫秒",
  quota?.tokenPlan?.windows?.[0]?.intervalEndsAt === 1792925487 * 1000,
  String(quota?.tokenPlan?.windows?.[0]?.intervalEndsAt),
);
check(
  "专属池也在里面",
  quota?.tokenPlan?.windows?.[1]?.label === "Flash-Lite积分池",
  String(quota?.tokenPlan?.windows?.[1]?.label),
);

/* ------------------------------------------------------------------ *
 * 额度问哪一台
 *
 * 额度接口的地址是代码里写死的（控制台那台）。平台行上写的是「这个平台在跟谁
 * 说话」：用户把地址指到别处时，额度也要问同一台 —— 否则自建/自测端点上的额度
 * 永远问不到。断言用 URL 解析的结果，不比手拼的字符串。
 * ------------------------------------------------------------------ */

section("额度问哪一台");

/** 自建端点。用户会填的形状：带 /v1 前缀。 */
const SELF = "https://self-hosted.invalid/v1";
const { store: platformDb } = await import("../../lib/store/index.ts");

/** 这一段时间里发出去的地址。 */
function askedSince(from: number): string[] {
  return asked.slice(from);
}

// 1. 模板平台：行上的地址等于模板的默认值 → 额度照旧问代码里那台。
senseSession();
mode.sensenova = "ok";
let mark = asked.length;
await senseNovaPoolsPlugin.probe(senseRow);
check(
  "模板平台（SenseNova）问的是默认那台",
  askedSince(mark).length === 1 && new URL(askedSince(mark)[0]).host === "platform.sensenova.cn",
  askedSince(mark).join(" / "),
);

// 2. 行上的地址是陌生域名：插件不认这一行，额度就是没有 —— 一台都不问。
//    这是反证：匹配要是没了（或者兜底到行上地址），这里就该有请求出去。
const selfSense = createOpenPlatform({ id: "self-sensenova", label: "陌生地址的平台", baseUrl: SELF });
check("陌生地址的平台建得起来（SenseNova）", selfSense.ok === true, selfSense.message);
const selfSenseId = accountOf("self-sensenova", "陌生地址的账号").row;
senseSession(selfSenseId);
const selfKindSnapshot: any = { plugins: {} };
check(
  "陌生地址 → kind 说没有额度（SenseNova）",
  (kindOf("openai")!.quotas(provider(selfSenseId)!, selfKindSnapshot) ?? []).length === 0,
);

// 3. 行上地址是空的（旧库、手改过的库）：退回默认那台，不拼空地址。
platformDb().prepare("UPDATE platform SET base_url = '' WHERE id = ?").run("self-sensenova");
mark = asked.length;
await senseNovaPoolsPlugin.probe(provider(selfSenseId)!);
check(
  "行上没地址 → SenseNova 退回默认那台",
  askedSince(mark).length === 1 && new URL(askedSince(mark)[0]).host === "platform.sensenova.cn",
  askedSince(mark).join(" / "),
);

// 4. 不传 base 的调用点（别处的代码还是这样调）：打的是默认那台，一字不改。
mark = asked.length;
await consoleApi("/console/v1/tokenplan/pool-usage", loadSession(senseRow.id)!);
check(
  "不传 base → SenseNova 打的是默认那台",
  askedSince(mark).length === 1 && new URL(askedSince(mark)[0]).host === "platform.sensenova.cn",
  askedSince(mark).join(" / "),
);

/* ------------------------------------------------------------------ *
 * probe 从不 reject
 * ------------------------------------------------------------------ */

section("probe 从不 reject");

{
  mode.sensenova = "net";
  // 上一段把会话清掉了：翻成 missing 也行，reject 不行。
  let threw = false;
  try {
    await senseNovaPoolsPlugin.probe(senseRow);
  } catch {
    threw = true;
  }
  check(`${senseNovaPoolsPlugin.id} 没抛`, threw === false);
}

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
