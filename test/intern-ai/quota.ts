// test/intern-ai/quota.ts — 书生·端砚的墨点：余额、批次、流水、还剩多少、怎么算。
//
//   node --experimental-strip-types test/intern-ai/quota.ts
//
// 离线：只调纯函数，不碰网关。
//
// 用的数据是按平台真实回答的形状编出来的，值不是账号里的真数。

import "../shared/data-dir-setup.ts";
import {
  estimateInkPoints,
  packExpired,
  parseBalance,
  parseCreditPack,
  parseCreditWindow,
  parseTransaction,
  parseTransactionPage,
  parseUsageSummary,
  usableCredits,
  INTERN_AI_MODEL_PRICES,
} from "../../lib/intern-ai/quota.ts";
import { check, finish, section } from "../shared/harness.ts";

section("墨点余额");

// 形状照平台真实回答抄的：墨点是小数字符串，时间是「本地时间，没有时区」
const balanceBody = {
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
      next_recover_at: "2026-10-22 19:56:38",
    },
    "7d": {
      enabled: true,
      limit_credits: "50.000000",
      used_credits: "1.079000",
      remaining_credits: "48.921000",
      next_recover_at: "2026-10-29 12:56:38",
    },
  },
  calculated_at: "2026-10-22 16:28:14",
};
const bal = parseBalance(balanceBody);
check("余额是小数", bal.availableCredits === 1.698, String(bal.availableCredits));
check("余额没有四舍五入成整数", bal.availableCredits !== 2);
check("批次数读到了", bal.activePackageCount === 1);
check("5 小时窗口读到了", bal.window5h.window === "5h" && bal.window5h.enabled);
check("窗口的数字是数字", bal.window5h.limitCredits === 10 && bal.window5h.remainingCredits === 9.751);
check("窗口的已用量读到了", bal.window5h.usedCredits === 0.249);
check("恢复时刻是字符串", bal.window5h.nextRecoverAt === "2026-10-22 19:56:38");
check("7 天窗口读到了", bal.window7d.window === "7d");
check("限流读到了", bal.rpmLimit === 50 && bal.decisionRpmLimit === 200 && bal.tpmLimit === 2000000);
check("账号能用", bal.accessStatus === 1);
// 平台没报 access_status 时是 null，不是 0：0 会被当成账号不可用。
const noAccess = parseBalance({ ...balanceBody, access_status: undefined });
check("没报 access_status → null（不是 0）", noAccess.accessStatus === null, String(noAccess.accessStatus));
const nullAccess = parseBalance({ ...balanceBody, access_status: null });
check("access_status 报 null → null", nullAccess.accessStatus === null, String(nullAccess.accessStatus));
const zeroAccess = parseBalance({ ...balanceBody, access_status: 0 });
check("access_status 报 0 → 0（跟「没报」不是一回事）", zeroAccess.accessStatus === 0, String(zeroAccess.accessStatus));
check("计算时刻读到了", bal.calculatedAt === "2026-10-22 16:28:14");
check("没开窗口的窗口 enabled 是 false", parseCreditWindow("x", {}).enabled === false);
check("空的回答不炸", parseBalance(null).availableCredits === 0);

section("墨点批次");

const pack = parseCreditPack({
  pkg_id: "pkg_free_monthly_base",
  issued_at: "2026-10-15 12:56:38",
  cycle_type: "monthly",
  current_cycle: { start_at: "2026-10-15 12:56:38", end_at: "2026-11-16 00:00:00" },
  total_credits: "10.000000",
  remaining_credits: "1.698000",
  status: "available",
  income_expense_type: "platform_grant",
  remark: "每月免费基础包",
  effective_at: "2026-10-15 12:56:38",
  expire_at: "2099-12-31 23:59:59",
});
check("批次 id 读到了", pack.id === "pkg_free_monthly_base");
check("周期读到了", pack.cycleType === "monthly");
check("本个周期的起止读到了", pack.cycleStartAt === "2026-10-15 12:56:38");
check("周期的结束读到了", pack.cycleEndAt === "2026-11-16 00:00:00");
check("批次的余额是小数", pack.remainingCredits === 1.698 && pack.totalCredits === 10);
check("批次的备注读到了", pack.remark === "每月免费基础包");
check("批次的收支类型读到了", pack.incomeExpenseType === "platform_grant");
check("批次的到期时刻读到了", pack.expireAt === "2099-12-31 23:59:59");
check("空的批次不炸", parseCreditPack({}).id === "");

section("墨点流水");

const tx = parseTransaction({
  occurred_at: "2026-10-22 00:00:00",
  income_expense_type: "consume",
  income_expense_type_name: "消费",
  credit_delta: "-0.249000",
  remark: "消费",
  pkg_id: "",
  model: "deepseek-v4.1-flash-1017",
  request_count: 22,
});
check("流水的时刻读到了", tx.occurredAt === "2026-10-22 00:00:00");
check("流水的变动量是小数", tx.creditDelta === -0.249, String(tx.creditDelta));
check("流水的类型读到了", tx.incomeExpenseType === "consume");
check("流水的中文名读到了", tx.incomeExpenseTypeName === "消费");
check("流水的模型读到了", tx.model === "deepseek-v4.1-flash-1017");
check("流水的请求数读到了", tx.requestCount === 22);
const page = parseTransactionPage({ items: [tx], total: 10 });
check("一页流水读到了", page.items.length === 1 && page.total === 10);
check("没有 items 不炸", parseTransactionPage({}).items.length === 0);

const usage = parseUsageSummary({
  sso_uid: "100000001",
  model: "all",
  start_date: "2026-10-01",
  end_date: "2026-10-22",
  summary: {
    total_tokens: 2439530,
    request_count: 147,
    consumed_credits: "8.302000",
    input_cached_tokens: 1299102,
    input_uncached_tokens: 1046634,
    output_tokens: 93794,
  },
  daily_usage: [{ date: "2026-10-18", total_tokens: 1630140, request_count: 96, consumed_credits: "5.680000" }],
});
check("用量汇总的 token 读到了", usage.totalTokens === 2439530);
check("用量汇总的墨点是小数", usage.consumedCredits === 8.302, String(usage.consumedCredits));
check("用量汇总的按天明细读到了", usage.dailyUsage.length === 1 && usage.dailyUsage[0]!.consumedCredits === 5.68);
check("空的用量汇总不炸", parseUsageSummary({}).totalTokens === 0);

section("还剩多少墨点");

const packs = [pack, parseCreditPack({ pkg_id: "pkg_2", status: "expired", remaining_credits: "999" })];
check("能用的是余额和窗口里小的那个", usableCredits(bal, packs) === 1.698, String(usableCredits(bal, packs)));
const noWindow = parseBalance({ available_credits: "10", usage_windows: { "5h": { enabled: false }, "7d": { enabled: false } } });
check("没开窗口时余额和批次里小的那个说了算", usableCredits(noWindow, packs) === 1.698, String(usableCredits(noWindow, packs)));
check("没有批次就只看余额", usableCredits(noWindow, []) === 10, String(usableCredits(noWindow, [])));
check("过期批次不算", usableCredits(noWindow, [packs[1]!]) === 0);
check("没有批次也不炸", usableCredits(bal, []) === 1.698);

check("状态是 expired 的批次算过期", packExpired({ ...pack, status: "expired" }));
check("状态是 voided 的批次算过期", packExpired({ ...pack, status: "voided" }));
check("状态是 used_up 的批次算过期", packExpired({ ...pack, status: "used_up" }));
check("available 的批次不算过期", !packExpired(pack));

section("墨点怎么算");

// 平台给的例子：缓存命中 100000 @2，未命中 500000 @10，输出 200000 @40 = 13.2
const points = estimateInkPoints(
  { cachedInputPerMillion: 2, inputPerMillion: 10, outputPerMillion: 40 },
  { cachedInputTokens: 100_000, inputTokens: 500_000, outputTokens: 200_000 },
);
check("算出来是 13.2", Math.abs(points - 13.2) < 1e-9, String(points));
check("免费模型不扣墨点", estimateInkPoints(INTERN_AI_MODEL_PRICES["intern-s2"]!, { cachedInputTokens: 1000, inputTokens: 1000, outputTokens: 1000 }) === 0);
check(
  "glm-5.3 的价对得上",
  Math.abs(estimateInkPoints(INTERN_AI_MODEL_PRICES["glm-5.3"]!, { cachedInputTokens: 0, inputTokens: 1_000_000, outputTokens: 0 }) - 8) < 1e-9,
);
check(
  "决策模型输出不计费",
  estimateInkPoints(INTERN_AI_MODEL_PRICES["intern-decision-4b"]!, { cachedInputTokens: 0, inputTokens: 1_000_000, outputTokens: 1_000_000 }) === 0.2,
);
check("空用量不扣墨点", estimateInkPoints(INTERN_AI_MODEL_PRICES["minimax-m3"]!, { cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 }) === 0);

finish();
