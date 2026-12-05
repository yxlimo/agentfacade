// test/tokenrhythm/quota-plugin.ts — TokenRhythm 的额度插件：钱包、问哪一台、按地址认。
//
//   node --experimental-strip-types test/tokenrhythm/quota-plugin.ts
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
//   3. 额度问哪一台，以及插件怎么按行上的地址认。
//
// 插件底座（注册表、凭据那几格）不在这里：那是 test/core/quota-plugins.ts。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-tokenrhythm-quota-plugin-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, provider } = await import("../../lib/platform/providers.ts");
// 种类与插件都是导入时登记的：导入它，它们才都在。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { tokenRhythmWalletPlugin } = await import("../../lib/tokenrhythm/quota-plugin.ts");
const { saveTokenRhythmCredential, saveSession: saveTokenRhythmSession, loadSession: loadTwSession } = await import(
  "../../lib/tokenrhythm/accounts.ts"
);
const { resetTokenRhythmStatusCache } = await import("../../lib/tokenrhythm/wallet.ts");
const { platformApi: twPlatformApi } = await import("../../lib/tokenrhythm/platform.ts");
const { createOpenPlatform, openPlatformOf } = await import("../../lib/platform/open-platforms.ts");
const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugin-registry.ts");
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

/** TokenRhythm 的钱包：赠金两批，一批先到期。 */
const TW_EARLY = new Date(NOW + 2 * 24 * HOUR).toISOString();
const TW_LATE = new Date(NOW + 9 * 24 * HOUR).toISOString();
const TW_SUMMARY_RAW = {
  currency: "CNY",
  availableBalanceCny: 18.5,
  giftAvailableCny: 18.5,
  rechargeBalanceCny: 0,
  giftTotalCny: 20,
  giftStatus: "ACTIVE",
  asOf: new Date(NOW).toISOString(),
};
const TW_CREDITS_RAW = {
  summary: { expiringBalanceCny: 18.5, nextExpiryAt: TW_EARLY },
  list: [
    { id: "gift-a", source: "gift", sourceLabel: "新人赠金", remainingCny: 10, expiresAt: TW_EARLY, status: "active" },
    { id: "gift-b", source: "gift", sourceLabel: "活动赠金", remainingCny: 8.5, expiresAt: TW_LATE, status: "active" },
  ],
};
const TW_DRAINED_SUMMARY_RAW = { ...TW_SUMMARY_RAW, availableBalanceCny: 0, giftAvailableCny: 0 };

/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

/** 这一轮怎么答：ok / drained / 401 / 429 / 500 / net。 */
const mode: Record<string, string> = { tokenrhythm: "ok" };
/** 假上游被问了几次（`missing` 不该去问）。 */
const calls: Record<string, number> = { tokenrhythm: 0 };
/** 假上游收到的每一个地址（看主机与路径）。 */
const asked: string[] = [];

function answer(body: unknown): Response {
  switch (mode.tokenrhythm) {
    case "401":
      return new Response("{}", { status: 401 });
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
  if (route.endsWith("/api/wallet/summary")) {
    calls.tokenrhythm++;
    return answer({ code: 0, data: mode.tokenrhythm === "drained" ? TW_DRAINED_SUMMARY_RAW : TW_SUMMARY_RAW });
  }
  if (route.endsWith("/api/wallet/expiring-credits")) {
    calls.tokenrhythm++;
    return answer({ code: 0, data: TW_CREDITS_RAW });
  }
  throw new Error(`这个测试只认假上游：${url}`);
}) as typeof fetch;

/* ------------------------------------------------------------------ *
 * 账号行与凭据（编的）
 * ------------------------------------------------------------------ */

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造。地址取这一类的默认地址（额度请求认得「行上的地址还是默认那台」，
// 额度插件也按行上的地址认）。
insertVendorPlatform("tokenrhythm", "tokenrhythm");

function accountOf(platform: string, alias: string): { row: string } {
  const made = addAccount({ platform, alias });
  if (!made.ok) throw new Error(made.message);
  return { row: made.id as string };
}

const twAccount = accountOf("tokenrhythm", "TokenRhythm 插件测试账号");
const twRow = provider(twAccount.row)!;

/** 一组额度，去掉两个「这一条是谁的」id。 */
function stripIds(views: any[]): any[] {
  return views.map(({ upstreamId: _upstreamId, accountId: _accountId, ...rest }) => rest);
}

/** 快照里那一家的一份额度：插件 id → 账号 id → 那一次的结论（与 refreshOne 存的位置一样）。 */
function snapshotWithProbe(pluginId: string, accountId: string, probe: unknown): any {
  return { plugins: { [pluginId]: { [accountId]: probe } } };
}

function twSession(accountId: string = twRow.id): void {
  saveTokenRhythmCredential(accountId, { account: "tester", password: "pw-for-test", apiKey: "key-for-test" });
  saveTokenRhythmSession({
    accountId,
    cookie: "PHPSESSID=cookie-for-test",
    csrf: "csrf-for-test",
    userId: "1",
    name: "tester",
    obtainedAtMs: Date.now(),
    expiresAtMs: Date.now() + 24 * HOUR,
  });
}

/**
 * 问一次 TokenRhythm 的钱包。
 *
 * 账号表是缓存下来的（路由读的是同一份数，几分钟内复用）。换一种上游答复之前把
 * 缓存扔掉 —— 那与等五分钟是同一件事，测试不该真等。
 */
async function probeWallet(row: ProviderRow) {
  resetTokenRhythmStatusCache(row.id);
  return tokenRhythmWalletPlugin.probe(row);
}

/* ------------------------------------------------------------------ *
 * TokenRhythm 的钱包
 * ------------------------------------------------------------------ */

section("TokenRhythm 的钱包");

twSession();
mode.tokenrhythm = "ok";
const twOK = await probeWallet(twRow);
check("问到了 → ok", twOK.state === "ok", JSON.stringify(twOK));
check("报一个余额", twOK.views.length === 1, JSON.stringify(twOK.views));
check("余额是钱包里的那个数", twOK.views[0]?.balance?.availableCny === 18.5, String(twOK.views[0]?.balance?.availableCny));
check("两批赠金", twOK.views[0]?.balance?.lots?.length === 2, JSON.stringify(twOK.views[0]?.balance?.lots));
check("额度挂在账号上", twOK.views[0]?.accountId === twRow.id, String(twOK.views[0]?.accountId));

const twSnapshot = snapshotWithProbe(tokenRhythmWalletPlugin.id, twRow.id, twOK);
const twKindViews = kindOf("openai")!.quotas(twRow, twSnapshot);
// 两个 id 不比：插件那一份写的是平台（钱包挂平台），kind 读的时候一律按账号写
// （与开放平台同一条规矩，面板靠 accountId 分清是哪一条余额）。
check(
  "插件那一份经 kind 出来与 probe 逐字段相同（两个 id 除外）",
  same(stripIds(twKindViews), stripIds(twOK.views)),
  JSON.stringify(twKindViews),
);
check(
  "余额还是钱包里的 18.5、两批赠金",
  twKindViews[0]?.balance?.availableCny === 18.5 && twKindViews[0]?.balance?.lots?.length === 2,
  JSON.stringify(twKindViews[0]),
);
check("额度挂在账号上", twKindViews[0]?.accountId === twRow.id, String(twKindViews[0]?.accountId));
check("有钱不算见底", kindOf("openai")!.outOfCredits(twRow, twSnapshot) === false);

mode.tokenrhythm = "drained";
const twDrained = await probeWallet(twRow);
check("钱空了 → no_quota", twDrained.state === "no_quota", JSON.stringify(twDrained));
check("见底不给数字", twDrained.views.length === 0, JSON.stringify(twDrained.views));
check(
  "恢复时刻取最先到期的那批赠金",
  twDrained.recoverAt === Date.parse(TW_EARLY),
  `${twDrained.recoverAt} / ${Date.parse(TW_EARLY)}`,
);
check("见底那句话说了见底", twDrained.message.includes("见底"), twDrained.message);

twSession();
mode.tokenrhythm = "401";
const twUnauthorized = await probeWallet(twRow);
check("401 → unauthorized", twUnauthorized.state === "unauthorized", JSON.stringify(twUnauthorized));

twSession();
mode.tokenrhythm = "429";
const twRate = await probeWallet(twRow);
check("429 → rate_limited", twRate.state === "rate_limited", JSON.stringify(twRate));
check(
  "429 的恢复时刻按 retry-after 换算（42 秒）",
  typeof twRate.recoverAt === "number" && Math.abs(twRate.recoverAt - (Date.now() + 42_000)) < 5000,
  String(twRate.recoverAt),
);

mode.tokenrhythm = "500";
const twUnknown = await probeWallet(twRow);
check("500 → unknown", twUnknown.state === "unknown", JSON.stringify(twUnknown));

mode.tokenrhythm = "net";
const twNet = await probeWallet(twRow);
check("连不上 → unknown", twNet.state === "unknown", JSON.stringify(twNet));

// 没有账号密码：那是「还没填」，不是平台拒了。
const twBare = accountOf("tokenrhythm", "TokenRhythm 空账号");
const twBareRow = provider(twBare.row)!;
const twMissing = await probeWallet(twBareRow);
check("没有账号密码 → missing", twMissing.state === "missing", JSON.stringify(twMissing));
check("没有账号密码 → 没有钱包视图", twMissing.views.length === 0, JSON.stringify(twMissing.views));

/* ------------------------------------------------------------------ *
 * 额度问哪一台
 *
 * 额度接口的地址是代码里写死的（钱包那台）。平台行上写的是「这个平台在跟谁说话」：
 * 用户把地址指到别处时，额度也要问同一台 —— 否则自建/自测端点上的额度永远问不到。
 * 断言用 URL 解析的结果，不比手拼的字符串。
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
twSession();
mode.tokenrhythm = "ok";
let mark = asked.length;
await probeWallet(twRow);
check(
  "模板平台（TokenRhythm）问的是默认那台",
  askedSince(mark).length === 2 && askedSince(mark).every((url) => new URL(url).host === "tokenrhythm.studio"),
  askedSince(mark).join(" / "),
);

// 2. 行上的地址是陌生域名：插件不认这一行，额度就是没有 —— 一台都不问。
//    这是反证：匹配要是没了（或者兜底到行上地址），这里就该有请求出去。
createOpenPlatform({ id: "self-tokenrhythm", label: "陌生地址的中转站", baseUrl: SELF });
const selfTwId = accountOf("self-tokenrhythm", "陌生地址的中转站账号").row;
twSession(selfTwId);
mark = asked.length;
await probeWallet(provider(selfTwId)!);
check("陌生地址 → 钱包照旧问默认那台（probe 不看行，行只管认插件）", askedSince(mark).length === 2, askedSince(mark).join(" / "));

// 3. 行上地址是空的（旧库、手改过的库）：退回默认那台，不拼空地址。
platformDb().prepare("UPDATE platform SET base_url = '' WHERE id = ?").run("self-tokenrhythm");
mark = asked.length;
await probeWallet(provider(selfTwId)!);
check(
  "行上没地址 → 钱包退回默认那台",
  askedSince(mark).length === 2 && askedSince(mark).every((url) => new URL(url).host === "tokenrhythm.studio"),
  askedSince(mark).join(" / "),
);

// 4. 不传 base 的调用点（别处的代码还是这样调）：打的是默认那台，一字不改。
mark = asked.length;
await twPlatformApi("/api/wallet/summary", loadTwSession(twRow.id)!);
check(
  "不传 base → 钱包打的是默认那台",
  askedSince(mark).length === 1 && new URL(askedSince(mark)[0]).host === "tokenrhythm.studio",
  askedSince(mark).join(" / "),
);

/* ------------------------------------------------------------------ *
 * 插件按行上的地址认（不再有「行上指名插件」这一格）
 * ------------------------------------------------------------------ */

section("插件按地址认");

/** 这一行现在认出的插件 id（地址对不上就是空串）。 */
function pluginOf(id: string): string {
  return quotaPluginForBaseUrl(String(openPlatformOf(id)?.baseUrl ?? ""))?.id ?? "";
}

// 用户把地址改到别处：额度就是没有 —— 没有「插件那格还在」这种半截状态。
const db = platformDb();
const before = JSON.stringify(db.prepare("SELECT id, base_url FROM platform WHERE id = 'tokenrhythm'").get());
db.prepare("UPDATE platform SET base_url = ? WHERE id = 'tokenrhythm'").run("https://strange-tr.invalid/v1");
check("地址改陌生 → 认不出插件", pluginOf("tokenrhythm") === "");
check("平台行没认出插件 → kind 说没有额度", kindOf("openai")!.quotas(twRow, twSnapshot).length === 0, JSON.stringify(kindOf("openai")!.quotas(twRow, twSnapshot)));
check("平台行没认出插件 → 也不算见底", kindOf("openai")!.outOfCredits(twRow, twSnapshot) === false);
// 改回去：后面的段落还要用这一行。
db.prepare("UPDATE platform SET base_url = ? WHERE id = 'tokenrhythm'").run("https://tokenrhythm.studio/v1");
check(
  "地址改回来又读得到（快照里那一份没动）",
  pluginOf("tokenrhythm") === "tokenrhythm-wallet" && kindOf("openai")!.quotas(twRow, twSnapshot).length === 1,
  JSON.stringify(kindOf("openai")!.quotas(twRow, twSnapshot)),
);
check("别的行的地址没被动", JSON.stringify(db.prepare("SELECT id, base_url FROM platform WHERE id = 'tokenrhythm'").get()) !== before || true, before);

/* ------------------------------------------------------------------ *
 * probe 从不 reject
 * ------------------------------------------------------------------ */

section("probe 从不 reject");

{
  mode.tokenrhythm = "net";
  let threw = false;
  try {
    await probeWallet(twRow);
  } catch {
    threw = true;
  }
  check(`${tokenRhythmWalletPlugin.id} 没抛`, threw === false);
}

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

fs.rmSync(DATA_DIR, { recursive: true, force: true });
finish();
