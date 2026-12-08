// lib/minimax/health.ts — MiniMax 账号上的余额、积分与套餐额度。
//
// 路由器握着会话，所以只有路由器能问平台；这里只把凭据读出来交给
// lib/minimax/ 的那几个抓取函数，读不到就是「不知道」（vendorMissing）。

import { configString } from "../system/config.ts";
import { regionKey } from "./hosts.ts";
import { readCredential } from "./auth.ts";
import { fetchMiniMaxBalance, fetchMiniMaxTokenPlanWithSession } from "./credits.ts";
import { fetchMiniMaxCreditFallback, fetchMiniMaxCreditsAndPoints, type CreditLot } from "./points.ts";
import { platformRows, vendorMissing, type VendorProbe } from "../upstream/provider-kinds.ts";
import type { PlatformHealth } from "../upstream/platform-plugin.ts";
/**
 * MiniMax 的区域，读进来就归一成 hosts.ts 的那两个键。
 *
 * 这里不做第二套归一：区域在这条路上只用来选主机和挑语言，而选主机
 * （resolveHost）、挑语言（checkin.ts 的 regionLanguage）都过 regionKey，所以
 * 传键就够。契约里 `global` 那个说法是「平台属于哪个区域」的措辞（见
 * upstreamRegion），不是这一层的词汇；regionKey 只认显式的 `en`，所以
 * `MINIMAX_REGION=global` 在这里与推理网关落到同一个区 —— 两边读的是同一个设置。
 */
const MINIMAX_REGION = regionKey(configString("MINIMAX_REGION", "cn"));

/**
 * MiniMax 账号上的余额。
 *
 * 路由器握着他的会话，所以只有路由器能问平台。
 */
export async function miniMaxBalance(providerId = "minimax"): Promise<VendorProbe<unknown>> {
  let accessToken = "";
  try {
    accessToken = (await readCredential(providerId)).accessToken;
  } catch {
    return vendorMissing();
  }
  return await fetchMiniMaxBalance(accessToken, MINIMAX_REGION);
}

/**
 * MiniMax Code 账号上的积分明细，和「还有没有积分」的判定值。
 *
 * 两件事读的是同一份答复，所以只发一次请求：一轮扫描对一个账号多发一个
 * credit/details，就是客户端不会做的事，平台看得到。
 * 读不到时 lots 是 null，判定值也是 null —— 那是「不知道」，不是「没有」。
 */
export async function miniMaxCreditLedger(
  providerId = "minimax",
): Promise<{ lots: CreditLot[] | null; points: number | null }> {
  const region = MINIMAX_REGION;
  try {
    const cred = await readCredential(providerId);
    return await fetchMiniMaxCreditsAndPoints(cred.accessToken, region);
  } catch {
    return { lots: null, points: null };
  }
}

/**
 * MiniMax Code 账号上的套餐额度。
 *
 * 只用会话读：会话是账号自己登录用的，每个账号都有，桌面客户端就是这么读的
 * （`/backend/account/token_plan/remains_percent`）。读不到就是读不到——没有
 * 第二条路，套餐 key 那套已经删了。
 */
export async function miniMaxCodeTokenPlan(providerId = "minimax"): Promise<VendorProbe<unknown>> {
  const region = MINIMAX_REGION;
  let accessToken = "";
  try {
    accessToken = (await readCredential(providerId)).accessToken;
  } catch {
    return vendorMissing();
  }
  return await fetchMiniMaxTokenPlanWithSession(accessToken, region);
}

/** 「Token Plan 达限后使用积分」这个开关，读不到是 null（不知道）。 */
export async function miniMaxCreditFallback(
  providerId = "minimax",
): Promise<{ enabled: boolean | null; at: number }> {
  const region = MINIMAX_REGION;
  try {
    const cred = await readCredential(providerId);
    return { enabled: await fetchMiniMaxCreditFallback(cred.accessToken, region), at: Date.now() };
  } catch {
    return { enabled: null, at: Date.now() };
  }
}

/** MiniMax 的那一桶：一个账号一行，余额、套餐额度、判定值、积分明细。 */
export const minimaxHealth: PlatformHealth = {
  async refresh(row, snapshot) {
    // 明细与判定值同源：一次扫描只发一次 credit/details
    const ledger = await miniMaxCreditLedger(row.id);
    const balance = await miniMaxBalance(row.id);
    const tokenPlan = await miniMaxCodeTokenPlan(row.id);
    platformRows(snapshot, "minimax")[row.id] = {
      balance: balance.state === "ok" ? balance.value : null,
      tokenPlan: tokenPlan.state === "ok" ? tokenPlan.value : null,
      // 结论另存一格：老的 balance / tokenPlan 只留成功时的值，读不出时
      // 面板要能分清「401」「5xx」「没登录」，不是一张空白。
      balanceProbe: balance,
      tokenPlanProbe: tokenPlan,
      credits: ledger.lots,
      points: { amount: ledger.points, at: Date.now() },
      creditFallbackEnabled: await miniMaxCreditFallback(row.id),
    };
  },
};
