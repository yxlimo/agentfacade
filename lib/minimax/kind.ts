// lib/minimax/kind.ts — the MiniMax Code kind.
//
// MiniMax Code is the closed client's gateway: a device login, an Anthropic
// endpoint, one session per account.
//
// It sits next to the platform module (./index.ts) rather than in lib/kinds/:
// everything it answers is a MiniMax fact — which credential opens the door,
// which models this client sees, when the plan runs out — so the file belongs
// in the vendor's directory and the module that declares the platform is the
// only thing that reads it. lib/kinds/ keeps the parts every kind shares
// (./shared.ts) and the two open platforms, which have no vendor directory.

import { isIgnoredPlanWindow } from "../platform/plan-window.ts";
import {
  currentHealthSnapshot,
  fromUpstreamStatus,
  refusedByCurrentSession,
  type ProviderKind,
  tokenPlanView,
  vendorProbeOf,
  type HealthSnapshot,
  type ProviderRow,
  type QuotaView,
  type TokenPlanView,
  sessionOnlyPlan,
} from "../kinds/shared.ts";
import { credentialStatus as minimaxCredentialStatus, loginAtMs as minimaxLoginAtMs } from "./auth.ts";
import { CredentialState } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { refreshSession as refreshMiniMaxSession } from "./oauth.ts";
import { runMiniMaxBenefits } from "./checkin.ts";
import { MINIMAX_MODELS, minimaxCatalogModels } from "./models.ts";
import { isLotExpired, type CreditLot } from "./points.ts";
import type { MiniMaxQuotaWindow } from "./credits.ts";
import { MINIMAX_UPSTREAM } from "./transport.ts";
import { platformRow } from "../upstream/provider-kinds.ts";

/** 这一账号那两次探测的结论（余额、套餐）。 */
function minimaxProbes(providerId: string, snapshot: HealthSnapshot | null | undefined) {
  const entry = platformRow(snapshot, "minimax", providerId);
  return {
    balance: vendorProbeOf(entry?.balanceProbe),
    plan: vendorProbeOf(entry?.tokenPlanProbe),
  };
}

/** 上游拒的是不是现在这一把令牌。 */
function minimaxRefused(providerId: string, snapshot?: HealthSnapshot | null): boolean {
  const probes = minimaxProbes(providerId, snapshot ?? currentHealthSnapshot());
  return refusedByCurrentSession([probes.balance, probes.plan], minimaxLoginAtMs(providerId));
}

function minimaxQuotas(provider: ProviderRow, snapshot: HealthSnapshot): QuotaView[] {
  const probes = minimaxProbes(provider.id, snapshot);
  // 不知道就不摆卡：全 0 的卡说的是「用完了」，而这里我们对额度一无所知。
  if (probes.plan && probes.plan.state !== "ok") return [];
  const balance = platformRow(snapshot, "minimax", provider.id).balance as any;
  const plan = minimaxTokenPlan(provider, snapshot);
  // 过期的不算：路由的判定（pointsFromLedger）跳过它们，面板也得跳过 ——
  // 不然同一个账号「面板有积分、路由判没钱」，两边说的不是一回事。
  const lots = ((platformRow(snapshot, "minimax", provider.id).credits ?? []) as CreditLot[]).filter(
    (lot) => !isLotExpired(Number(lot?.expireAtMs ?? 0)),
  );
  if (!balance && !plan && !lots.length) return [];
  // 积分：签到给的那种。账户余额（query_balance）说的是平台上的钱，Code
  // 账号上是零 —— 积分在明细里。
  const granted = lots.reduce((sum, lot) => sum + Number(lot?.granted ?? 0), 0);
  const remaining = lots.reduce((sum, lot) => sum + Number(lot?.remaining ?? 0), 0);
  const consumed = lots.reduce((sum, lot) => sum + Number(lot?.consumed ?? 0), 0);
  return [
    {
      upstreamId: provider.platform,
      accountId: provider.id,
      credits: {
        total: granted,
        used: consumed,
        remaining,
        lots: lots.map((lot, index) => ({
          id: `minimax-credit-${index}`,
          sourceLabel: Number(lot?.creditType) === 2 ? "签到积分" : "账户积分",
          remaining: Number(lot?.remaining ?? 0),
          expiresAt: Number(lot?.expireAtMs ?? 0),
          status: Number(lot?.remaining ?? 0) > 0 ? "有效" : "已用完",
        })),
        note: "签到给的积分，30 天有效（只算未过期的）",
      },
      ...(plan ? { tokenPlan: plan } : {}),
    },
  ];
}

/** The plan of one provider, out of the snapshot. */
function minimaxTokenPlan(provider: ProviderRow, snapshot: HealthSnapshot): TokenPlanView | undefined {
  const mine = platformRow(snapshot, "minimax", provider.id);
  return tokenPlanView(mine.tokenPlan);
}

/** 平台给的时间：毫秒或者 ISO 字符串。 */
function timeMs(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  const text = String(value ?? "").trim();
  if (!text) return 0;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 窗口里还剩百分之多少。读不到就是「还有」（100）。 */
function percentLeft(value: unknown): number {
  if (value === null || value === undefined || value === "") return 100;
  const raw = Number(String(value).replace("%", "").trim());
  return Number.isFinite(raw) ? raw : 100;
}

/**
 * 套餐窗口什么时候恢复额度。
 *
 * 与 lib/router/account-cooldown.ts 的 planWindowEndsAt 同一套取舍：先看见底的
 * 窗口（那一格结束了账号才有额度），多个见底窗口取最晚的那个 —— 少一个都不行；
 * 没有见底的窗口就退回还没到的最早到期点。
 */
function planRecovery(windows: MiniMaxQuotaWindow[], now = Date.now()): number | null {
  let exhausted: number | null = null;
  let soonest: number | null = null;
  for (const window of windows) {
    if (isIgnoredPlanWindow(window)) continue;
    for (const key of ["intervalEndsAt", "weeklyEndsAt"] as const) {
      const at = timeMs(window?.[key]);
      if (!at || at <= now) continue;
      if (soonest === null || at < soonest) soonest = at;
    }
    const intervalAt = timeMs(window?.intervalEndsAt);
    if (intervalAt > now && percentLeft(window?.intervalPercent) <= 0) {
      if (exhausted === null || intervalAt > exhausted) exhausted = intervalAt;
    }
    const weeklyAt = timeMs(window?.weeklyEndsAt);
    if (weeklyAt > now && percentLeft(window?.weeklyPercent) <= 0) {
      if (exhausted === null || weeklyAt > exhausted) exhausted = weeklyAt;
    }
  }
  return exhausted ?? soonest;
}

export const minimaxKind: ProviderKind = {
  kind: "minimax",
  label: "MiniMax Code",
  login: "device",
  policies: ["single", "fallback"],
  baseUrl: () => MINIMAX_UPSTREAM.replace(/\/messages$/, ""),
  // 推理用的就是登录会话：access token 本身是推理凭据，没有第二把 key。
  inferWith: "session",
  // 凭据只有登录会话：额度也跟着它走，没有第二把 key 可填。
  //
  // 「这一类不收 key」这句答复带着缘故（面板上早就是这个意思）；别的登录型平台
  // 不写它：它们的答复是「没有这个账号」，写上去就换了意思。
  credentials: sessionOnlyPlan({
    title: "MiniMax Code 的凭据",
    noKeyNote: "it logs in, there is no key to write",
    refused: (accountId) => minimaxRefused(accountId),
  }),
  credential: (provider) => {
    const raw = minimaxCredentialStatus(provider.id);
    const view = fromUpstreamStatus(raw, "session");
    if (raw.mode === "file") view.detail = view.detail || "读的是桌面端的 store，刷新由桌面端负责";
    if (!minimaxRefused(provider.id)) return view;
    return { ...view, status: CredentialState.ERROR, detail: "令牌被上游拒绝，需重新登录" };
  },
  models: () => minimaxCatalogModels(MINIMAX_MODELS),
  quotas: (provider, snapshot) => minimaxQuotas(provider, snapshot),
  benefits: (provider) => runMiniMaxBenefits(provider.id),
  // 客户端自己按时间表换令牌，网关也这样（见 lib/runtime/periodic.ts）。
  refresh: async (provider) => {
    await refreshMiniMaxSession(provider.id);
  },
  outOfCredits: (provider, snapshot) => {
    // 账户余额不是那道闸：这个网关用的是 coding plan，余额是 0 也能跑。看 plan 的窗口。
    const mine = platformRow(snapshot, "minimax", provider.id);
    // 快照里存的是平台原样的窗口，视频窗口（video）也在里面 —— 排掉。
    const windows = ((mine.tokenPlan?.windows ?? []) as MiniMaxQuotaWindow[]).filter((w) => !isIgnoredPlanWindow(w));
    if (!windows.length) return false;
    // 视频窗口（video）已经被 IGNORED_PLAN_WINDOWS 排掉了（网关只服务文本
    // 模型），剩下的窗口都是文本的：任一文本窗口见底，这个账号的 plan 就没了。
    const planSpent = windows.every(
      (w) => Number(w.intervalPercent ?? 100) <= 0 || Number(w.weeklyPercent ?? 100) <= 0,
    );
    if (!planSpent) return false;
    // plan 见底不等于账号不能用：平台在窗口达限后还能扣积分，前提是账号里有
    // 积分，而且「Token Plan 达限后使用积分」那个开关是开的（开关关着就是
    // 2067）。所以能不能用 = plan 还有额度 或（积分 > 0 且开关开）。
    //
    // 两个数都可能是 null（读不到）。读不到是「不知道」，不是「没有」：只有
    // 明确读到积分 0、或者明确读到开关关，才允许判成没钱；不知道就退回旧行为
    // （只看 plan 窗口），不因为一次读失败就把账号判死。
    const points = mine.points?.amount;
    const fallback = mine.creditFallbackEnabled?.enabled;
    return !(typeof points === "number" && points > 0 && fallback === true);
  },
  recoverAt: (provider, snapshot) => {
    const mine = platformRow(snapshot, "minimax", provider.id);
    const windows = (mine.tokenPlan?.windows ?? []) as MiniMaxQuotaWindow[];
    return planRecovery(windows);
  },
};
