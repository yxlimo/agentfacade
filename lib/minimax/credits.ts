// lib/minimax/credits.ts — what the MiniMax accounts have left.
//
// Both things here are read with the account's own session:
//
//   the account balance   GET /account/query_balance
//   the token plan quota  GET /backend/account/token_plan/remains_percent
//
// The token plan is the subscription: its usage runs in a five-hour window and
// a weekly one, and what is left of each is a percentage. The balance is the
// money on the platform account — the cash, the vouchers and the credits, with
// the credits being the ones that were given rather than paid for.

import {
  vendorFailed,
  vendorMissing,
  vendorOk,
  vendorUnauthorized,
  type VendorProbe,
} from "../upstream/provider-kinds.ts";
import type { Json } from "../core/json.ts";
import { resolveHost } from "./hosts.ts";

/**
 * MiniMax 也有 `base_resp.status_code`，它不是 HTTP 状态码：0 是成功，别的
 * 都是业务码。这几个码说的是「这把令牌不行」，其余非 0 是这一轮问不到。
 *
 * 依据：客户端那套接口共用的 base_resp；假上游测试里逐码核对。上游没给一份
 * 完整的码表，所以只认有明确证据的几个，不把所有非 0 码都算成鉴权失败。
 */
const AUTH_FAILURE_CODES = new Set([
  1004, // login expired / token invalid
  1005, // unauthorized
  2062, // token invalid
]);


/**
 * The platform hosts, keyed by region — `cn` / `en`, the keys every MiniMax
 * host table uses (see regionKey in hosts.ts). `en` is the region the account
 * records call `global`.
 */
export const MINIMAX_API_HOSTS = {
  cn: "https://api.minimax.cn",
  en: "https://api.minimaxi.com",
} as const;

/**
 * The balance and token plan host.
 *
 * No setting of its own: nothing has ever needed to move these two apart from
 * the rest of the surface, so `MINIMAX_API_BASE` is the only override here and
 * the region table is the fallback. A knob of its own would be a panel entry
 * nobody sets.
 */
export function minimaxApiHost(region = "cn"): string {
  return resolveHost({ shared: "MINIMAX_API_BASE", defaults: MINIMAX_API_HOSTS, region });
}

/** The money on the account. */
export interface MiniMaxBalance {
  /** What can be spent. */
  available: number;
  /** The money that was paid in. */
  cash: number;
  /** The vouchers. */
  voucher: number;
  /** The credits — the ones that were given. */
  credit: number;
  /** What is owed. */
  owed: number;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * The account balance.
 *
 * The OAuth session of the MiniMax Code gateway answers this one, so the
 * gateway can report what its own account has without a second credential.
 */
export type MiniMaxBalanceProbe = VendorProbe<MiniMaxBalance>;

/** 问余额，答一个结论。没有令牌就是 `missing`：压根没问。 */
export async function fetchMiniMaxBalance(
  accessToken: string,
  region = "cn",
): Promise<MiniMaxBalanceProbe> {
  if (!accessToken) return vendorMissing();
  try {
    const r = await fetch(`${minimaxApiHost(region)}/account/query_balance`, {
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401 || r.status === 403) {
      return vendorUnauthorized(`上游拒绝了这把令牌（HTTP ${r.status}）`);
    }
    if (!r.ok) return vendorFailed(`上游答了 HTTP ${r.status}`);
    const body: Json | null = await r.json().catch(() => null);
    if (!body) return vendorFailed("上游的答复不是 JSON");
    const code = Number(body?.base_resp?.status_code ?? 0);
    if (code !== 0) {
      if (AUTH_FAILURE_CODES.has(code)) {
        return vendorUnauthorized(`上游拒绝了这把令牌（业务码 ${code}）`);
      }
      return vendorFailed(`上游报了业务错误 ${code}`);
    }
    return vendorOk({
      available: num(body.available_amount),
      cash: num(body.cash_balance),
      voucher: num(body.voucher_balance),
      credit: num(body.credit_balance),
      owed: num(body.owed_amount),
    });
  } catch (e) {
    return vendorFailed(`问不到余额：${(e as Error)?.message ?? String(e)}`);
  }
}

/** One model's share of the token plan. */
export interface MiniMaxQuotaWindow {
  /** The name of the group: `general`, `video`, … */
  model: string;
  /** What is left of the five-hour window, in percent. */
  intervalPercent: number;
  /** What is left of the weekly window, in percent. */
  weeklyPercent: number;
  /** When the five-hour window ends. */
  intervalEndsAt: string | null;
  /** When the weekly window ends. */
  weeklyEndsAt: string | null;
  /** How much of the five-hour window is left, in milliseconds. */
  intervalRemainsMs: number;
  /** How much of the weekly window is left, in milliseconds. */
  weeklyRemainsMs: number;
}

export interface MiniMaxTokenPlan {
  windows: MiniMaxQuotaWindow[];
}

const iso = (ms: unknown): string | null =>
  typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;

/**
 * A percentage the platform reports as a string: "0%", "100%", "-1%".
 *
 * "-1%" means the platform has no number for it (an unlimited plan), so it
 * counts as zero rather than as a negative percentage.
 */
function percent(raw: unknown): number {
  const text = String(raw ?? "").replace("%", "").trim();
  const value = Number(text);
  return Number.isFinite(value) ? value : 0;
}

/**
 * The token plan's usage, read with the account's own session.
 *
 * The Code client reads the plan from `/backend/account/token_plan/remains_percent`
 * with the session, and that works for every account — the session is what the
 * account logs in with. There is no second way to read it.
 *
 * The platform reports the window as "how much is *used*" out of the total, so
 * what is left is the difference between the two.
 */
export type MiniMaxTokenPlanProbe = VendorProbe<MiniMaxTokenPlan>;

export async function fetchMiniMaxTokenPlanWithSession(
  accessToken: string,
  region = "cn",
): Promise<MiniMaxTokenPlanProbe> {
  if (!accessToken) return vendorMissing();
  try {
    const r = await fetch(`${minimaxApiHost(region)}/backend/account/token_plan/remains_percent`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (r.status === 401 || r.status === 403) {
      return vendorUnauthorized(`上游拒绝了这把令牌（HTTP ${r.status}）`);
    }
    if (!r.ok) return vendorFailed(`上游答了 HTTP ${r.status}`);
    const body: Json | null = await r.json().catch(() => null);
    if (!body) return vendorFailed("上游的答复不是 JSON");
    const code = Number(body?.base_resp?.status_code ?? 0);
    if (code !== 0) {
      if (AUTH_FAILURE_CODES.has(code)) {
        return vendorUnauthorized(`上游拒绝了这把令牌（业务码 ${code}）`);
      }
      return vendorFailed(`上游报了业务错误 ${code}`);
    }
    const rows = Array.isArray(body.model_remains) ? body.model_remains : [];
    return vendorOk({
      windows: rows.map((row: Json) => ({
        model: String(row?.model_name ?? ""),
        intervalPercent: percent(row?.current_interval_total_percent) - percent(row?.current_interval_used_percent),
        weeklyPercent: percent(row?.current_weekly_total_percent) - percent(row?.current_weekly_used_percent),
        intervalEndsAt: iso(row?.end_time),
        weeklyEndsAt: iso(row?.weekly_end_time),
        intervalRemainsMs: num(row?.remains_time),
        weeklyRemainsMs: num(row?.weekly_remains_time),
      })),
    });
  } catch (e) {
    return vendorFailed(`问不到套餐额度：${(e as Error)?.message ?? String(e)}`);
  }
}
