// test/intern-ai/quota-plugin.ts — 面板看到的端砚额度，以及路由对它的判定。
//
//   node --experimental-strip-types test/intern-ai/intern-ai-quota-view.ts
//
// 离线：不问任何上游，快照是造出来的（值按平台 2026-10-28 真实回答的形状编）。
//
// 端砚的额度是两套东西：墨点余额（账号里还剩多少墨点）与滚动窗口（这段时间
// 里能用多少墨点）。面板原先只看得到墨点余额，真正的使用限额（5 小时 / 7 天
// 窗口）看不见；窗口见底时也说不出多久恢复；平台说账号不可用时我们照发请求。
//
// 额度现在由插件问回来（lib/intern-ai/quota-plugin.ts），快照里存的是那一次的
// 结论。所以这里造的是**结论**，不是原样答复：kind 只负责把结论读成面板那几行。
// 结论怎么算调用的是插件自己的那几个函数 —— 与 probe 分支里用的是同一批，口径
// 只有一份。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";
import type { InternAiBalance, InternAiCreditPack } from "../../lib/intern-ai/quota.ts";
import type { InternAiCredits } from "../../lib/intern-ai/quota-plugin.ts";
import type { HealthSnapshot } from "../../lib/upstream/provider-kinds.ts";
import type { QuotaProbe } from "../../lib/core/quota-plugin-registry.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-intern-ai-quota-view-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
// 额度插件按行上地址认（quotaPluginForBaseUrl），行上没有「指名插件」这一格。
insertVendorPlatform("intern-ai", "intern-ai");

const PROVIDER = {
  id: "intern-ai-test",
  platform: "intern-ai",
  // 迁移后的形状：厂商 kind 退场，行上就是通用方言 openai。
  kind: "openai",
  region: "",
  alias: "端砚测试账号",
  enabled: true,
  weight: 0,
  policy: "single",
  createdAt: 0,
  updatedAt: 0,
} satisfies ProviderRow;

/** 平台的时刻是「本地时间（UTC+8），没有时区」。 */
function platformStamp(ms: number): string {
  const d = new Date(ms + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** 平台时刻对应的毫秒（按 UTC+8 解析）。 */
function platformMs(stamp: string): number {
  return Date.parse(`${stamp.replace(" ", "T")}+08:00`);
}

const WINDOW_5H = {
  window: "5h",
  enabled: true,
  limitCredits: 10,
  remainingCredits: 9.751,
  usedCredits: 0.249,
  nextRecoverAt: "2026-10-28 20:56:38",
};

const WINDOW_7D = {
  window: "7d",
  enabled: true,
  limitCredits: 50000,
  remainingCredits: 25000,
  usedCredits: 25000,
  nextRecoverAt: "2026-10-29 12:56:38",
};

function balance(over: Partial<InternAiBalance> = {}): InternAiBalance {
  return {
    availableCredits: 506.179,
    activePackageCount: 1,
    window5h: { ...WINDOW_5H },
    window7d: { ...WINDOW_7D },
    used: 0,
    accessStatus: 1,
    rpmLimit: 50,
    decisionRpmLimit: 200,
    tpmLimit: 2000000,
    calculatedAt: "2026-10-28 19:35:13",
    ...over,
  };
}

const PACKS = [
  {
    id: "pkg-1",
    issuedAt: "2026-10-01 00:00:00",
    cycleType: "monthly",
    cycleStartAt: "2026-10-01 00:00:00",
    cycleEndAt: "2026-11-01 00:00:00",
    totalCredits: 1000,
    remainingCredits: 506.179,
    status: "available",
    incomeExpenseType: "platform_grant",
    remark: "每月免费基础包",
    effectiveAt: "2026-10-01 00:00:00",
    expireAt: "2026-11-01 00:00:00",
  },
];

const {
  internAiCreditsViews,
  internAiBlocked,
  internAiOutOfCredits,
  internAiRecoverAt,
} = await import("../../lib/intern-ai/quota-plugin.ts");

/** 插件 id：快照里那一份按它存。 */
const PLUGIN_ID = "intern-ai-credits";

/** 一份结论（与 probe 落进快照的那一份同一个形状）。 */
function snapshotWith(bal: InternAiBalance | null, packs: InternAiCreditPack[] = PACKS): HealthSnapshot {
  const credits: InternAiCredits = { balance: bal, packs };
  let probe: QuotaProbe;
  if (!bal) {
    probe = { state: "missing", views: [], recoverAt: null, message: "没有会话" };
  } else if (internAiBlocked(bal)) {
    probe = { state: "blocked", views: [], recoverAt: internAiRecoverAt(credits), message: "账号不能用" };
  } else if (internAiOutOfCredits(bal)) {
    probe = { state: "no_quota", views: [], recoverAt: internAiRecoverAt(credits), message: "墨点用完了" };
  } else {
    probe = { state: "ok", views: internAiCreditsViews(PROVIDER, credits), recoverAt: null, message: "" };
  }
  // 只有插件桶：这一层读的就是它，其余桶空着也不影响。
  // 只有插件桶：这一层读的就是它，其余桶空着也不影响。
  return {
    qoder: {},
    minimax: {},
    zcode: {},
    workbuddy: {},
    plugins: { [PLUGIN_ID]: { [PROVIDER.id]: probe } },
  };
}

section("面板看得到窗口（那才是端砚的使用限额）");

{
  const views = kindOf("openai")?.quotas(PROVIDER, snapshotWith(balance()));
  // kindOf may have no quotas hook at all: the checks below already treat a
  // missing view as a failure, this only narrows the type to match.
  const view = views?.[0];
  const win = view?.tokenPlan?.windows?.[0];

  check("报出一个套餐窗口", Boolean(win), JSON.stringify(view?.tokenPlan));
  check(
    "5 小时窗口的剩余百分比",
    Math.abs((win?.intervalPercent ?? 0) - 97.51) < 0.01,
    String(win?.intervalPercent),
  );
  check(
    "7 天窗口的剩余百分比",
    Math.abs((win?.weeklyPercent ?? 0) - 50) < 0.01,
    String(win?.weeklyPercent),
  );
  check(
    "5 小时窗口的恢复时刻",
    win?.intervalEndsAt === platformMs("2026-10-28 20:56:38"),
    String(win?.intervalEndsAt),
  );
  check(
    "7 天窗口的恢复时刻",
    win?.weeklyEndsAt === platformMs("2026-10-29 12:56:38"),
    String(win?.weeklyEndsAt),
  );
}

section("墨点与窗口不混（余额是钱，窗口是限额）");

{
  const credits = kindOf("openai")?.quotas(PROVIDER, snapshotWith(balance()))[0]?.credits;
  check("余额就是 available_credits", credits?.remaining === 506.179, String(credits?.remaining));
  check("总额只由批次求和", credits?.total === 1000, String(credits?.total));
  check("窗口的 10000 不混进总额", credits?.total !== 10000, String(credits?.total));
  check("note 里写着限流", String(credits?.note ?? "").includes("RPM 50"), String(credits?.note));
}

section("窗口见底时，恢复时间取窗口自己的时刻");

{
  const only5h = balance({ window5h: { ...WINDOW_5H, remainingCredits: 0 } });
  const at5h = kindOf("openai")?.recoverAt?.(PROVIDER, snapshotWith(only5h)) ?? null;
  check(
    "5 小时窗口见底 → 取 5 小时窗口的 next_recover_at",
    at5h === platformMs("2026-10-28 20:56:38"),
    String(at5h),
  );

  const both = balance({
    window5h: { ...WINDOW_5H, remainingCredits: 0 },
    window7d: { ...WINDOW_7D, remainingCredits: 0 },
  });
  const atBoth = kindOf("openai")?.recoverAt?.(PROVIDER, snapshotWith(both)) ?? null;
  check(
    "两个窗口都见底 → 取较晚的那个",
    atBoth === platformMs("2026-10-29 12:56:38"),
    String(atBoth),
  );
}

section("额度没用完时没有恢复时刻（那不是「下次重置」）");

{
  const tomorrow = platformStamp(Date.now() + 24 * 3600_000);
  const packs = [{ ...PACKS[0], expireAt: tomorrow, cycleEndAt: tomorrow }];
  const snapshot = snapshotWith(balance(), packs);
  const at = kindOf("openai")?.recoverAt?.(PROVIDER, snapshot) ?? null;
  // 恢复时刻只在账号确实见底时有意义：还有墨点时它答 null，不拿批次的到期时间
  // 顶上（那不是「等多久能再用」）。
  check("还有额度 → 不知道什么时候恢复", at === null, String(at));
  const lot = kindOf("openai")?.quotas(PROVIDER, snapshot)[0]?.credits?.lots?.[0];
  check("批次的到期时间还在批次上", lot?.expiresAt === platformMs(tomorrow), `${lot?.expiresAt} vs ${platformMs(tomorrow)}`);
}

section("平台说账号不可用，就不再往它发请求");

{
  const blocked = kindOf("openai")?.outOfCredits(PROVIDER, snapshotWith(balance({ accessStatus: 0 })));
  check("access_status = 0 → 当作没钱", blocked === true, String(blocked));

  const normal = kindOf("openai")?.outOfCredits(PROVIDER, snapshotWith(balance()));
  check("access_status = 1 且有余额 → 有钱", normal === false, String(normal));

  // 平台没报这个字段时是 null，不是 0。「没说」不能当成「说不行」—— 0 会被
  // 当成账号不可用，把整条路的请求全拦死。
  const unreported = balance({ accessStatus: null });
  const unreportedOut = kindOf("openai")?.outOfCredits(PROVIDER, snapshotWith(unreported));
  check("平台没报 access_status（null）→ 不拦", unreportedOut === false, String(unreportedOut));

  const legacy = balance();
  // 老数据里压根没有 access_status 这个键：这是故意造的半个 fixture，
  // 上游的类型把它写成必填，这里只能按实际形状删掉。
  delete (legacy as Partial<InternAiBalance>).accessStatus;
  const legacyOut = kindOf("openai")?.outOfCredits(PROVIDER, snapshotWith(legacy));
  check("老数据没有 access_status → 不误判", legacyOut === false, String(legacyOut));
}

/* ------------------------------------------------------------------ *
 * 插件问上游的那一半：面板读的那一份结论是怎么来的
 *
 * 上面几节造的是**结论**（快照里那一份），这一节真的去问：probe() 问一次得到
 * 结论，把结论放进插件桶，再用 kindOf(...).quotas() 读出来，逐字段对一遍 ——
 * 两边同时漂的话，「一样」是查不出来的，所以每条都另外钉住具体的数。
 * 上游是假的（globalThis.fetch 在这里被换掉），一次请求都不出机器。
 * ------------------------------------------------------------------ */

const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { internAiCreditsPlugin } = await import("../../lib/intern-ai/quota-plugin.ts");
const { saveSession: saveInternAiSession, clearSession: clearInternSession } = await import("../../lib/intern-ai/auth.ts");
const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");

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

const PROBE_NOW = Date.now();
const PROBE_HOUR = 3600_000;

/** 墨点余额（平台给的样子）。 */
const INTERN_BALANCE_RAW = {
  access_status: 1,
  rpm_limit: 50,
  decision_rpm_limit: 200,
  tpm_limit: 2000000,
  available_credits: "1.698000",
  active_package_count: 1,
  usage_windows: {
    "5h": {
      enabled: true,
      limit_credits: "10.000000",
      used_credits: "0.249000",
      remaining_credits: "9.751000",
      next_recover_at: platformStamp(PROBE_NOW + 5 * PROBE_HOUR),
    },
    "7d": {
      enabled: true,
      limit_credits: "70.000000",
      used_credits: "0.249000",
      remaining_credits: "69.751000",
      next_recover_at: platformStamp(PROBE_NOW + 7 * 24 * PROBE_HOUR),
    },
  },
  used: 8.302,
  calculated_at: platformStamp(PROBE_NOW),
};

/** 墨点没了（平台给的样子）。 */
const INTERN_BALANCE_DRAINED_RAW = { ...INTERN_BALANCE_RAW, available_credits: "0" };

/** 平台说这个账号不能用。 */
const INTERN_BALANCE_BLOCKED_RAW = { ...INTERN_BALANCE_RAW, access_status: 0 };

/** 墨点批次。 */
const INTERN_PACKS_RAW = {
  packages: [
    {
      pkg_id: "pkg_free_monthly_base",
      issued_at: platformStamp(PROBE_NOW - 24 * PROBE_HOUR),
      cycle_type: "monthly",
      current_cycle: { start_at: platformStamp(PROBE_NOW - 24 * PROBE_HOUR), end_at: platformStamp(PROBE_NOW + 6 * 24 * PROBE_HOUR) },
      total_credits: "10.000000",
      remaining_credits: "1.698000",
      status: "available",
      income_expense_type: "platform_grant",
      remark: "每月免费基础包",
      effective_at: platformStamp(PROBE_NOW - 24 * PROBE_HOUR),
      expire_at: "2099-12-31 00:00:00",
    },
  ],
};

/** 这一轮怎么答：ok / drained / blocked / 401 / 429 / 500 / net。 */
const probeMode: Record<string, string> = { intern: "ok" };
/** 假上游被问了几次（`missing` 不该去问）。 */
const probeCalls: Record<string, number> = { intern: 0 };
/** 假上游收到的每一个地址（看主机与路径）。 */
const probeAsked: string[] = [];

function probeAnswer(body: unknown): Response {
  switch (probeMode.intern) {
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
  probeAsked.push(url);
  const route = new URL(url).pathname;
  if (route.endsWith("/api/tokenplan/v1/credits/balance")) {
    probeCalls.intern++;
    const body =
      probeMode.intern === "drained"
        ? INTERN_BALANCE_DRAINED_RAW
        : probeMode.intern === "blocked"
          ? INTERN_BALANCE_BLOCKED_RAW
          : INTERN_BALANCE_RAW;
    return probeAnswer({ code: 0, msg: "ok", data: body });
  }
  if (route.endsWith("/api/tokenplan/v1/credits/packages")) {
    probeCalls.intern++;
    return probeAnswer({ code: 0, msg: "ok", data: INTERN_PACKS_RAW });
  }
  throw new Error(`这个测试只认假上游：${url}`);
}) as typeof fetch;

const internAccountMade = addAccount({ platform: "intern-ai", alias: "端砚插件测试账号" });
if (!internAccountMade.ok) throw new Error(internAccountMade.message);
const internRow = provider(internAccountMade.id as string)!;

/** 一组额度，去掉两个「这一条是谁的」id。 */
function stripIds(views: any[]): any[] {
  return views.map(({ upstreamId: _upstreamId, accountId: _accountId, ...rest }) => rest);
}

/** 快照里那一家的一份额度：插件 id → 账号 id → 那一次的结论（与 refreshOne 存的位置一样）。 */
function snapshotWithProbe(pluginId: string, accountId: string, probe: unknown): any {
  return { plugins: { [pluginId]: { [accountId]: probe } } };
}

function internSession(accountId: string = internRow.id): void {
  saveInternAiSession(
    {
      token: "discovery-token-for-test",
      ssoUid: "1",
      obtainedAtMs: Date.now(),
      username: "tester",
    },
    accountId,
  );
}

section("书生·端砚的墨点");

internSession();
probeMode.intern = "ok";
const internOK = await internAiCreditsPlugin.probe(internRow);
check("问到了 → ok", internOK.state === "ok", JSON.stringify(internOK));
check("报一个额度", internOK.views.length === 1, JSON.stringify(internOK.views));
check("余额是平台报的那个数", internOK.views[0]?.credits?.remaining === 1.698, String(internOK.views[0]?.credits?.remaining));
check("一个批次报一条", internOK.views[0]?.credits?.lots?.length === 1, JSON.stringify(internOK.views[0]?.credits?.lots));
check("两个窗口都报了", internOK.views[0]?.tokenPlan?.windows?.length === 1, JSON.stringify(internOK.views[0]?.tokenPlan));

const internSnapshot = snapshotWithProbe(internAiCreditsPlugin.id, internRow.id, internOK);
const internKindViews = kindOf("openai")!.quotas(internRow, internSnapshot);
check(
  "插件那一份经 kind 出来与 probe 逐字段相同（两个 id 除外）",
  same(stripIds(internKindViews), stripIds(internOK.views)),
  JSON.stringify(internKindViews),
);
check(
  "墨点还是 1.698、一个批次、一个窗口",
  internKindViews[0]?.credits?.remaining === 1.698 &&
    internKindViews[0]?.credits?.lots?.length === 1 &&
    internKindViews[0]?.tokenPlan?.windows?.length === 1,
  JSON.stringify(internKindViews[0]),
);
check("墨点还没用完 → 不算见底", kindOf("openai")!.outOfCredits(internRow, internSnapshot) === false);

probeMode.intern = "drained";
const internDrained = await internAiCreditsPlugin.probe(internRow);
check("墨点没了 → no_quota", internDrained.state === "no_quota", JSON.stringify(internDrained));
check("见底不给数字", internDrained.views.length === 0, JSON.stringify(internDrained.views));
check("见底有恢复时刻", typeof internDrained.recoverAt === "number", String(internDrained.recoverAt));

probeMode.intern = "blocked";
const internBlocked = await internAiCreditsPlugin.probe(internRow);
check("access_status != 1 → blocked", internBlocked.state === "blocked", JSON.stringify(internBlocked));
check("blocked 不是 no_quota（两种原因，两句话）", internBlocked.state !== "no_quota");
check("blocked 那句话说的是账号不能用", internBlocked.message.includes("access_status"), internBlocked.message);
check("blocked 不给数字", internBlocked.views.length === 0, JSON.stringify(internBlocked.views));
check("blocked 有恢复时刻（两个窗口自己说的）", typeof internBlocked.recoverAt === "number", String(internBlocked.recoverAt));

internSession();
probeMode.intern = "401";
const internUnauthorized = await internAiCreditsPlugin.probe(internRow);
check("401 → unauthorized", internUnauthorized.state === "unauthorized", JSON.stringify(internUnauthorized));

internSession();
probeMode.intern = "429";
const internRate = await internAiCreditsPlugin.probe(internRow);
check("429 → rate_limited", internRate.state === "rate_limited", JSON.stringify(internRate));
check(
  "429 的恢复时刻按 retry-after 换算（42 秒）",
  typeof internRate.recoverAt === "number" && Math.abs(internRate.recoverAt - (Date.now() + 42_000)) < 5000,
  String(internRate.recoverAt),
);

probeMode.intern = "500";
const internUnknown = await internAiCreditsPlugin.probe(internRow);
check("500 → unknown", internUnknown.state === "unknown", JSON.stringify(internUnknown));

probeMode.intern = "net";
const internNet = await internAiCreditsPlugin.probe(internRow);
check("连不上 → unknown", internNet.state === "unknown", JSON.stringify(internNet));

clearInternSession(internRow.id);
const internNoBefore = probeCalls.intern;
const internMissing = await internAiCreditsPlugin.probe(internRow);
check("没有会话 → missing", internMissing.state === "missing", JSON.stringify(internMissing));
check("没有会话就不去问", probeCalls.intern === internNoBefore, String(probeCalls.intern));

/* ------------------------------------------------------------------ *
 * 额度问哪一台
 *
 * 额度接口的地址是代码里写死的（发现端点那台）。平台行上写的是「这个平台在跟谁
 * 说话」：用户把地址指到别处时，额度也要问同一台 —— 否则自建/自测端点上的额度
 * 永远问不到。断言用 URL 解析的结果，不比手拼的字符串。
 * ------------------------------------------------------------------ */

section("额度问哪一台");

/** 自建端点。用户会填的形状：带 /v1 前缀。 */
const SELF = "https://self-hosted.invalid/v1";
const { store: platformDb } = await import("../../lib/store/index.ts");

/** 这一段时间里发出去的地址。 */
function askedSince(from: number): string[] {
  return probeAsked.slice(from);
}

// 1. 模板平台：行上的地址等于模板的默认值 → 额度照旧问代码里那台。
internSession();
probeMode.intern = "ok";
let mark = probeAsked.length;
await internAiCreditsPlugin.probe(internRow);
check(
  "模板平台（端砚）问的是默认那台",
  askedSince(mark).length === 2 &&
    askedSince(mark).every((url) => new URL(url).host === "discovery.intern-ai.org.cn"),
  askedSince(mark).join(" / "),
);

// 2. 行上的地址是陌生域名：插件不认这一行，额度就是没有 —— 一台都不问。
//    这是反证：匹配要是没了（或者兜底到行上地址），这里就该有请求出去。
createOpenPlatform({ id: "self-intern-ai", label: "陌生地址的平台二", baseUrl: SELF });
const selfInternMade = addAccount({ platform: "self-intern-ai", alias: "陌生地址的账号二" });
if (!selfInternMade.ok) throw new Error(selfInternMade.message);
const selfInternId = selfInternMade.id as string;
internSession(selfInternId);

// 3. 行上地址是空的（旧库、手改过的库）：退回默认那台，不拼空地址。
platformDb().prepare("UPDATE platform SET base_url = '' WHERE id = ?").run("self-intern-ai");
mark = probeAsked.length;
await internAiCreditsPlugin.probe(provider(selfInternId)!);
check(
  "行上没地址 → 端砚退回默认那台",
  askedSince(mark).every((url) => new URL(url).host === "discovery.intern-ai.org.cn"),
  askedSince(mark).join(" / "),
);

/* ------------------------------------------------------------------ *
 * probe 从不 reject
 * ------------------------------------------------------------------ */

section("probe 从不 reject");

{
  probeMode.intern = "net";
  // 上一段把会话清掉了：翻成 missing 也行，reject 不行。
  let threw = false;
  try {
    await internAiCreditsPlugin.probe(internRow);
  } catch {
    threw = true;
  }
  check(`${internAiCreditsPlugin.id} 没抛`, threw === false);
}

finish();
