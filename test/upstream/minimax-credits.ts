// test/upstream/minimax-credits.ts — MiniMax 的「还能不能用」：plan 额度，或者积分加开关。
//
//   node --experimental-strip-types test/upstream/minimax-credits.ts
//
// 离线：上游是本地起的一个假服务，不碰真接口。
//
// 平台在 Token Plan 窗口达限之后，如果账号里有积分、而且「Token Plan 达限后使用
// 积分」这个开关开着，就会继续答（扣积分）；开关关着才回 2067。所以判定是
//
//   可用 = plan 还有额度  或  (积分 > 0 且 开关开)
//
// 覆盖：
//
//   1. 一轮扫描对同一账号只发一次 credit/details（明细与判定值同源）；
//   2. 请求参数是客户端原样 —— 不带翻页参数，签名头照旧；
//   3. 过期条目在本地被过滤（客户端的答复里就带着过期条目）；
//   4. workspace 的 id 字段叫 workspace_id，是数字 0 也认；
//   5. 读不到是 null ——「不知道」，不是「没有」；空明细才是 0；
//   6. 六种判定：积分与开关的四种组合、读不到退回旧行为、plan 有额度、视频窗口。
//
// 假上游的答复形状照真机（2026-10-27 用只读探针录的）：get_user_extra_info 的
// workspaces 在根级，id 叫 workspace_id；credit/details 的金额是字符串。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";
import type { HealthSnapshot } from "../../lib/upstream/provider-kinds.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";
import type { MiniMaxTokenPlan } from "../../lib/minimax/credits.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-credits-"));
process.env.FACADE_DATA_DIR = tmp;


/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

const DAY = 86_400_000;
const now = Date.now();

/** 假上游怎么答：改成 error 就是「读不到」。 */
let mode: "ok" | "error" = "ok";

/** workspace 列表：真机在根级，id 叫 workspace_id，数字。 */
/** get_user_extra_info 里的一条 workspace（字段按上游原样）。 */
interface WorkspaceRow {
  workspace_id?: number;
  workspace_name?: string;
  workspace_type?: number;
  selected?: boolean;
  op_group_id?: string;
  personal_plan_type?: number;
  opcredit_balance?: number;
  total_remains_credit?: number;
  has_token_plan?: boolean;
  token_plan_tier?: string;
}

/** credit/details 里的一条（金额是字符串）。 */
interface CreditDetailRow {
  credit_type?: number;
  granted_amount?: string;
  remaining_amount?: string;
  expire_at_ms?: number;
}

let workspaceRows: WorkspaceRow[] | null = [
  {
    workspace_id: 7,
    workspace_name: "other",
    op_group_id: "grp-old",
    selected: false,
  },
  {
    workspace_id: 0,
    workspace_name: "mol",
    workspace_type: 0,
    selected: true,
    personal_plan_type: 3,
    op_group_id: "grp-1",
    // 这两个字段是开放平台的积分，不是 MiniMax Code 的，不该被读
    opcredit_balance: 0,
    total_remains_credit: 0,
    has_token_plan: true,
    token_plan_tier: "Plus",
  },
];

/** 积分明细：一页一行组；返回 null 就是答复里没有 details。 */
let creditPageRows: (page: number) => CreditDetailRow[] | null = () => [
  {
    credit_type: 2,
    granted_amount: "500.00",
    remaining_amount: "400.00",
    expire_at_ms: now + 30 * DAY,
  },
  {
    credit_type: 2,
    granted_amount: "2,000.00",
    remaining_amount: "1,234.50",
    expire_at_ms: now + 30 * DAY,
  },
  {
    credit_type: 2,
    granted_amount: "999.00",
    remaining_amount: "999.00",
    expire_at_ms: now - DAY,
  },
];

let creditHeaders: Record<string, string> = {};
let creditQuery = new URLSearchParams();
/** 这一轮里 credit/details 被问了几次。一轮扫描只该问一次。 */
let creditHits = 0;
let fallbackHeaders: Record<string, string> = {};
/** 会话读套餐额度的那个接口被问了几次。 */
let sessionPlanHits = 0;
/** 旧的 key 路径（开放平台那个接口）被问了几次：不该问了。 */
let keyPlanHits = 0;

const fake = http.createServer((req, res) => {
  const url = req.url ?? "";
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const collect = (then: () => void) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", then);
  };

  if (mode === "error") {
    return send(500, { base_resp: { status_code: 500 } });
  }

  // workspace 列表：客户端取 selected 那条。
  if (url.startsWith("/matrix/api/v1/user/get_user_extra_info")) {
    return collect(() =>
      send(200, {
        user_extra: {},
        ...(workspaceRows ? { workspaces: workspaceRows } : {}),
        base_resp: { status_code: 0, status_msg: "success" },
      }),
    );
  }

  // 积分明细：要签名，参数是客户端原样（没有翻页参数），金额是字符串。
  if (url.startsWith("/minimax-cloud/api/v1/credit/details")) {
    creditHeaders = req.headers as Record<string, string>;
    const parsed = new URL(url, "http://fake");
    creditQuery = parsed.searchParams;
    creditHits += 1;
    const page = Number(parsed.searchParams.get("page_number") ?? "1");
    const rows = creditPageRows(page);
    if (rows === null) {
      return send(200, { base_resp: { status_code: 0 } });
    }
    return send(200, { details: rows, base_resp: { status_code: 0, status_msg: "success" } });
  }

  // 开关：不要签名，要 X-Group-Id。
  if (url.startsWith("/backend/account/token_plan_credit")) {
    fallbackHeaders = req.headers as Record<string, string>;
    return send(200, {
      total_credits: 0,
      used_credits: 0,
      remaining_credits: 0,
      token_plan_credit_fallback_enabled: true,
      base_resp: { status_code: 0 },
    });
  }

  if (url.startsWith("/backend/account/token_plan/remains_percent")) {
    sessionPlanHits += 1;
    return send(200, {
      model_remains: [
        {
          model_name: "general",
          start_time: now,
          end_time: now + 5 * 3600_000,
          remains_time: 5 * 3600_000,
          current_interval_used_percent: "0%",
          current_interval_total_percent: "100%",
          weekly_start_time: now,
          weekly_end_time: now + 7 * DAY,
          weekly_remains_time: 7 * DAY,
          current_weekly_used_percent: "10%",
          current_weekly_total_percent: "100%",
        },
      ],
      base_resp: { status_code: 0, status_msg: "success" },
    });
  }

  // 旧的 key 路径：MiniMax Code 不该再走它。
  if (url.startsWith("/v1/token_plan/remains")) {
    keyPlanHits += 1;
    return send(200, {
      model_remains: [],
      base_resp: { status_code: 0 },
    });
  }

  send(404, { base_resp: { status_code: 404 } });
});

await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const fakeBase = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

// 平台地址在模块加载时读，所以要在 import 之前设好。MINIMAX_API_BASE 是离线
// 测试统一用的那个假上游地址，积分与开关也跟着它走。
process.env.MINIMAX_API_BASE = fakeBase;

/* ------------------------------------------------------------------ *
 * 一、积分求和
 * ------------------------------------------------------------------ */

section("一轮扫描只问一次 credit/details");

// 先加载注册表：minimax 那一条会把 auth / transport 的循环依赖先跑完。从
// checkin.ts（points.ts 用它签名）先进去会在 AUTH_MODE 初始化之前取它。
await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { fetchMiniMaxCreditsAndPoints, fetchMiniMaxCreditFallback, pointsFromLedger } = await import(
  "../../lib/minimax/points.ts"
);

creditHits = 0;
const first = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
check(
  "明细与判定值来自一次请求（未过期求和，千分位、含小数）",
  creditHits === 1 && first.points === 1634.5 && first.lots?.length === 3,
  `hits=${creditHits} points=${String(first.points)} lots=${String(first.lots?.length)}`,
);
check(
  "请求带签名，参数是客户端原样（不带 page_number / page_size / include_expired）",
  Boolean(creditHeaders.yy && creditHeaders["x-timestamp"] && creditHeaders["x-signature"]) &&
    !creditQuery.has("page_number") &&
    !creditQuery.has("page_size") &&
    !creditQuery.has("include_expired"),
  JSON.stringify({ keys: Object.keys(creditHeaders), query: creditQuery.toString() }),
);

// 全过期：能答，但一分钱都没有 —— 0，不是 null。
// 客户端的答复里就带着过期条目，所以过滤必须在本地做。
creditPageRows = () => [
  {
    credit_type: 2,
    granted_amount: "999.00",
    remaining_amount: "999.00",
    expire_at_ms: now - DAY,
  },
];
const expiredOnly = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
check(
  "已过期条目在本地被跳过（pointsFromLedger 自己过滤，不依赖请求参数）",
  expiredOnly.points === 0 && pointsFromLedger(expiredOnly.lots) === 0,
  String(expiredOnly.points),
);

// 空明细：确实没有积分。
creditPageRows = () => [];
const empty = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
check("明细为空数组 → 0（不是 null）", empty.points === 0 && empty.lots?.length === 0, String(empty.points));

// 答复再长也不翻页：判定只要一个结论，多发一个请求就是客户端不会做的事。
creditPageRows = () =>
  Array.from({ length: 50 }, () => ({ remaining_amount: "1.00", expire_at_ms: now + DAY }));
creditHits = 0;
const fullPage = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
check(
  "条目多也只发一次请求，不翻页",
  fullPage.points === 50 && creditHits === 1,
  `${String(fullPage.points)} hits=${creditHits}`,
);

// 答复里没有 details 数组：形状不认识，当作不知道。
creditPageRows = () => null;
const noDetails = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
check(
  "答复里没有 details 数组 → null（不是 0）",
  noDetails.points === null && noDetails.lots === null,
  String(noDetails.points),
);

/* ------------------------------------------------------------------ *
 * 二、读不到就是 null
 * ------------------------------------------------------------------ */

section("读不到是「不知道」，不是「没有」");

mode = "error";
const noPoints = await fetchMiniMaxCreditsAndPoints("session-token", "cn");
const noFallback = await fetchMiniMaxCreditFallback("session-token", "cn");
check(
  "积分或开关读不到就是 null",
  noPoints.points === null && noPoints.lots === null && noFallback === null,
  `${String(noPoints.points)} ${String(noFallback)}`,
);
mode = "ok";

/* ------------------------------------------------------------------ *
 * 三、workspace 与开关
 * ------------------------------------------------------------------ */

section("workspace_id 是数字 0 也认");

creditPageRows = () => [{ remaining_amount: "400.00", expire_at_ms: now + DAY }];
const fallback = await fetchMiniMaxCreditFallback("session-token", "cn");
check(
  "workspace_id 为数字 0 仍取到 workspace（开关带上了选中那条的 X-Group-Id）",
  fallback === true && fallbackHeaders["x-group-id"] === "grp-1",
  `${String(fallback)} group=${String(fallbackHeaders["x-group-id"])}`,
);
check(
  "开关请求没带签名",
  !fallbackHeaders.yy && !fallbackHeaders["x-signature"],
  JSON.stringify(Object.keys(fallbackHeaders)),
);

/* ------------------------------------------------------------------ *
 * 四、判定
 * ------------------------------------------------------------------ */

await import("../../lib/kinds/index.ts");

// 这个 kind 的判定只读账号 id 与快照：其余几格是行上本来就有的默认值。
const account = {
  id: "minimax",
  kind: "minimax",
  platform: "minimax",
  alias: "",
  region: "",
  enabled: true,
  policy: "single",
  weight: 0,
  createdAt: 0,
  updatedAt: 0,
} satisfies ProviderRow;

const spentPlan = {
  windows: [{ model: "general", intervalPercent: 0, weeklyPercent: 0 }],
};
const freshPlan = {
  windows: [{ model: "general", intervalPercent: 80, weeklyPercent: 70 }],
};

/** 一份快照：plan 窗口 + 积分 + 开关（undefined 就是读不到）。 */
function snapshotWith(
  plan: unknown,
  points: number | null | undefined,
  fallback: boolean | null | undefined,
): HealthSnapshot {
  return {
    minimax: {
      minimax: {
        balance: 0,
        tokenPlan: plan,
        credits: [],
        points: points === undefined ? undefined : { amount: points, at: Date.now() },
        creditFallbackEnabled: fallback === undefined ? undefined : { enabled: fallback, at: Date.now() },
      },
    },
    qoder: {},
    zcode: {},
    workbuddy: {},
    plugins: {},
    // 只填 MiniMax 那一个桶：别的桶这一节不读，省得把它们一个个编出来。
  };
}

const kind = kindOf("minimax");
const outOfCredits = (snapshot: HealthSnapshot) => kind?.outOfCredits?.(account, snapshot);

section("plan 见底之后看积分与开关");

check(
  "plan 见底 + 积分 100 + 开关开 → 还能用",
  outOfCredits(snapshotWith(spentPlan, 100, true)) === false,
  String(outOfCredits(snapshotWith(spentPlan, 100, true))),
);
check(
  "plan 见底 + 积分 0 + 开关开 → 没钱",
  outOfCredits(snapshotWith(spentPlan, 0, true)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 0, true))),
);
check(
  "plan 见底 + 积分 100 + 开关关 → 没钱（积分不许自动花）",
  outOfCredits(snapshotWith(spentPlan, 100, false)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 100, false))),
);
check(
  "plan 见底 + 积分读不到 → 退回只看 plan（没钱）",
  outOfCredits(snapshotWith(spentPlan, undefined, true)) === true,
  String(outOfCredits(snapshotWith(spentPlan, undefined, true))),
);
check(
  "plan 见底 + 开关读不到 → 退回只看 plan（没钱）",
  outOfCredits(snapshotWith(spentPlan, 100, undefined)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 100, undefined))),
);
check(
  "plan 还有额度 → 能用，积分多少都不看",
  outOfCredits(snapshotWith(freshPlan, 0, false)) === false,
  String(outOfCredits(snapshotWith(freshPlan, 0, false))),
);

section("视频窗口照旧不参与判定");

const videoFull = {
  windows: [
    { model: "general", intervalPercent: 0, weeklyPercent: 0 },
    { model: "video", intervalPercent: 100, weeklyPercent: 100 },
  ],
};
check(
  "视频窗口满着也不算有钱",
  outOfCredits(snapshotWith(videoFull, 0, true)) === true,
  String(outOfCredits(snapshotWith(videoFull, 0, true))),
);
check(
  "只有视频窗口就没有判定依据",
  outOfCredits(snapshotWith({ windows: [videoFull.windows[1]] }, 0, false)) === false,
  String(outOfCredits(snapshotWith({ windows: [videoFull.windows[1]] }, 0, false))),
);

/* ------------------------------------------------------------------ *
 * 五、套餐额度：只走会话
 * ------------------------------------------------------------------ */

section("套餐额度只走会话");

const { miniMaxCodeTokenPlan } = await import("../../lib/admin/upstreams.ts");
const { setSecret: writeDbSecret } = await import("../../lib/store/index.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("minimax");
// 额度读的是某个账号的会话：参数是账号 id，不是平台名。
const minimaxId = String(addAccount({ platform: "minimax" }).id);
if (!minimaxId) throw new Error("账号没有建出来");

// 没有会话：读不到，也不打上游。
sessionPlanHits = 0;
keyPlanHits = 0;
const noSession = await miniMaxCodeTokenPlan(minimaxId);
check("没有会话就是 missing 结论", noSession?.state === "missing", JSON.stringify(noSession));
check(
  "没有会话就不打上游（连旧的那条路也不走）",
  sessionPlanHits === 0 && keyPlanHits === 0,
  `${sessionPlanHits} ${keyPlanHits}`,
);

// 有会话：读的是会话那个接口。
writeDbSecret(`session:provider:${minimaxId}`, "session", {
  accessToken: "session-token",
  refreshToken: "refresh-token",
  expiresAtMs: Date.now() + 3600_000,
  generation: 1,
  loginAtMs: Date.now(),
});
sessionPlanHits = 0;
keyPlanHits = 0;
const withSession = await miniMaxCodeTokenPlan(minimaxId);
// 「ok」那一份的值是 unknown：这里只读它的那一个窗口表。
const withSessionPlan = withSession?.state === "ok" ? (withSession.value as MiniMaxTokenPlan) : null;
check(
  "有会话就读到了套餐额度",
  withSession?.state === "ok" && withSessionPlan?.windows?.length === 1,
  JSON.stringify(withSession),
);
check(
  "读的是会话那个接口，没走旧的 key 路径",
  sessionPlanHits === 1 && keyPlanHits === 0,
  `${sessionPlanHits} ${keyPlanHits}`,
);

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

fake.close();
// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
