// lib/workbuddy/benefits.ts — the daily benefits of the WorkBuddy account.
//
// The check-in, the Buddy that travels and brings a gift back, the tasks, the
// streak and the blind box. The order matters: the tasks hand out the lottery
// chances and the energy the later steps use.
//
// Only the check-in and the Buddy trip are in the simulated client. The others
// are the account's own API and answer when they are asked — the tasks hand
// out credits, and the streak reports the days — so they are used as well.

import { loadSession as loadWorkBuddySession, type WorkBuddySession } from "./auth.ts";
import { clientToken, dataOf, GROWTH, workbuddyApi } from "./api.ts";
import type { BenefitOutcome } from "../upstream/provider-kinds.ts";
import type { Json } from "../core/json.ts";

/** The numeric code the API answers with, when it answers with one. */
function businessCode(body: Json | null): number {
  const code = body?.code;
  return typeof code === "number" ? code : 0;
}

/**
 * What the check-in step found out.
 *
 * `signedIn` means the platform said today is already taken. `statusUnavailable`
 * means we could not ask — that is "unknown", never "not signed".
 */
interface CheckinOutcome {
  credits: number;
  signedIn?: boolean;
  statusUnavailable?: boolean;
}

/**
 * How the platform answers the check-in (shapes from recorded replies; the
 * account fields are placeholders):
 *
 *   POST /v2/billing/meter/checkin-activity-status ->
 *     { code: 0, data: { today_checked_in: <bool>, streak_days: <number> } }
 *   `today_checked_in: true` is the platform's own "already signed in today",
 *   with the streak in `streak_days`.
 *
 *   POST /v2/billing/meter/daily-checkin ->
 *     either { code: <n>, data: { credit: <number> } } on a fresh claim,
 *     or HTTP 400 with { code: 10001 } when the day was already claimed —
 *     that too means today is signed in.
 */
async function workbuddyCheckin(
  session: WorkBuddySession,
  report: string[],
  providerId: string,
): Promise<CheckinOutcome> {
  const status = await workbuddyApi(session, "/v2/billing/meter/checkin-activity-status", "POST", undefined, providerId);
  if (status.status !== 200) {
    // The status endpoint is the only place that says whether today is taken;
    // without it we would be guessing. Say "could not ask", not "not signed".
    report.push(`查签到状态失败（HTTP ${status.status}）`);
    return { credits: 0, statusUnavailable: true };
  }
  const info = dataOf(status.body) ?? {};
  if (info.today_checked_in) {
    report.push(`今日已签到（连签 ${info.streak_days ?? "?"} 天）`);
    return { credits: 0, signedIn: true };
  }
  const claim = await workbuddyApi(session, "/v2/billing/meter/daily-checkin", "POST", undefined, providerId);
  // 10001 means the day was already claimed — a normal outcome, not a failure.
  if (claim.status === 400 && businessCode(claim.body) === 10001) {
    report.push("今日已签到");
    return { credits: 0, signedIn: true };
  }
  if (claim.status === 0) {
    // No answer at all: the request may or may not have landed upstream, so
    // today's state is unknown — not "not signed". A refusal is a different
    // thing: the platform answered and said no.
    report.push("签到失败（上游没答上来）");
    return { credits: 0, statusUnavailable: true };
  }
  if (claim.status < 200 || claim.status >= 300) {
    // The claim itself was refused: today really is not signed in.
    report.push(`签到失败（HTTP ${claim.status}）：${claim.body?.msg ?? ""}`);
    return { credits: 0 };
  }
  const got = Number(dataOf(claim.body)?.credit ?? dataOf(claim.body)?.today_credit ?? 0);
  report.push(`签到成功 +${got} 积分`);
  return { credits: Number.isFinite(got) ? got : 0, signedIn: true };
}

/**
 * The Buddy that travels somewhere and brings a gift back.
 */
async function workbuddyTravel(session: WorkBuddySession, report: string[], providerId: string): Promise<number> {
  let credits = 0;
// 1. The Buddy that travels somewhere and brings a gift back.
const travel = await workbuddyApi(session, `${GROWTH}/buddy/travel/status`, "GET", undefined, providerId);
if (travel.status === 200) {
  const state = dataOf(travel.body) ?? {};
  const gift = Number(state.reward_credit ?? 0);
  // 回来没有：平台说回来的时刻（arrive_at）。它在路上的时候也会说
  // reward_credit —— 那是它带回来多少，不是现在有 —— 所以先看它回没回来。
  // 状态名是平台自己起的，靠不住；回来的时刻靠得住。
  const back = Number(state.arrive_at ?? 0);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const onTheRoad =
    state.state === "traveling" || (back > 0 && back > nowSeconds);
  // 有礼物等着 = 平台说有积分、有这一趟的记录，而且 Buddy 已经回来了。
  const waiting = gift > 0 && Boolean(state.record_id) && !onTheRoad;
  if (waiting) {
    // The official client sends an empty body here; the record id is not
    // needed, and the server does not look at it.
    const claim = await workbuddyApi(session, `${GROWTH}/buddy/travel/claim`, "POST", {}, providerId);
    if (claim.status >= 200 && claim.status < 300) {
      const got = Number(dataOf(claim.body)?.reward_credit ?? gift);
      credits += got;
      report.push(`领旅行礼物 +${got} 积分`);
    } else {
      // The gift is still waiting: it must not be thrown away by sending the
      // Buddy out again.
      report.push(`领旅行礼物失败：${claim.body?.msg ?? `HTTP ${claim.status}`}`);
    }
  } else if (onTheRoad) {
    // Say when the Buddy is back and what it brings, so the log alone
    // explains a gift that has not arrived yet.
    const when = back > 0 ? new Date(back * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "?";
    report.push(`Buddy 在路上，${when} 回来，礼物 ${gift} 积分`);
  } else {
    // Say where the Buddy is, so the log alone explains a missing gift.
    report.push(`Buddy 状态：${String(state.state ?? "?")}`);
  }
  // Send the Buddy out again, so there is a gift to collect tomorrow.
  //
  // Only from a Buddy that is idle: one that is on the road is already out,
  // and one with a gift waiting for us must not be sent away before the gift
  // is picked up.
  if (!state.daily_limit_reached && state.state === "idle" && !waiting) {
    const config = await workbuddyApi(session, `${GROWTH}/buddy/travel/config`, "GET", undefined, providerId);
    const locations = dataOf(config.body)?.locations;
    if (Array.isArray(locations) && locations[0]?.id) {
      const depart = await workbuddyApi(session, `${GROWTH}/buddy/travel/depart`, "POST", { location_id: locations[0].id }, providerId);
      if (depart.status >= 200 && depart.status < 300) {
        const name = dataOf(depart.body)?.location?.name ?? "?";
        report.push(`派 Buddy 去${name}`);
      } else {
        report.push(`派 Buddy 失败：${depart.body?.msg ?? `HTTP ${depart.status}`}`);
      }
    }
  }
}

  return credits;
}


/**
 * The tasks: take the ones that are not taken, then claim the finished ones.
 */
async function workbuddyTasks(session: WorkBuddySession, report: string[], providerId: string): Promise<number> {
  let credits = 0;
// 2. The tasks: take the ones that are not taken, then claim the finished ones.
const tasks = await workbuddyApi(session, `${GROWTH}/tasks`, "GET", undefined, providerId);
const list = Array.isArray(dataOf(tasks.body)?.tasks) ? (dataOf(tasks.body).tasks as any[]) : [];
const titles = new Map<string, string>();
for (const t of list) titles.set(t.task_code, t.title ?? t.task_code);
const pending = list
  .filter((t) => t.task_code && !t.locked && t.accept_status === "not_accepted")
  .map((t) => t.task_code as string);
if (pending.length) {
  // The endpoint takes the codes in one array, in batches.
  for (let i = 0; i < pending.length; i += 20) {
    const batch = pending.slice(i, i + 20);
    const accept = await workbuddyApi(session, `${GROWTH}/tasks/accept`, "POST", { task_codes: batch }, providerId);
    const results = Array.isArray(dataOf(accept.body)?.results) ? (dataOf(accept.body).results as any[]) : [];
    let ok = 0;
    for (const r of results) {
      if (r.status === "error") {
        report.push(`接任务「${titles.get(r.task_code) ?? r.task_code}」失败：${r.message ?? ""}`);
      } else {
        ok++;
      }
    }
    if (!results.length) ok = accept.status >= 200 && accept.status < 300 ? batch.length : 0;
    report.push(`接了 ${ok} 个任务`);
  }
}
for (const t of list) {
  if (t.locked || t.accept_status !== "completed" || !t.task_code) continue;
  const claim = await workbuddyApi(session, `${GROWTH}/tasks/${t.task_code}/claim`, "POST", {}, providerId);
  if (claim.status >= 200 && claim.status < 300) {
    if (dataOf(claim.body)?.already_claimed) {
      report.push(`任务奖「${titles.get(t.task_code)}」已领过`);
      continue;
    }
    const got = Number(dataOf(claim.body)?.credit ?? t.reward_credit ?? 0);
    const energy = Number(dataOf(claim.body)?.energy ?? t.reward_energy ?? 0);
    credits += got;
    report.push(`领任务奖「${titles.get(t.task_code)}」+${got} 积分${energy ? ` +${energy} 能量` : ""}`);
  } else {
    report.push(`领任务奖「${titles.get(t.task_code)}」失败：${claim.body?.msg ?? `HTTP ${claim.status}`}`);
  }
}

  return credits;
}

/**
 * The days of the month that were not active, and so can be made up.
 *
 * The calendar answers with a cell per day and a score; a day with no score
 * was not active. The rule follows the desktop app: this month, before today,
 * after the activity started, and not already made up — the most recent break
 * first, so the streak comes back as soon as possible.
 */
const ACTIVITY_START = "2026-06-17";

function pickMissedDays(heatmap: Json, streak: Json | null | undefined): string[] {
  const today = heatmap?.today?.date;
  if (typeof today !== "string") return [];
  const cells = (Array.isArray(heatmap?.cells) ? heatmap.cells : []) as { date?: unknown; score?: unknown }[];
  const madeUp = new Set(
    Array.isArray(streak?.makeup_dates) ? streak.makeup_dates.map((d: unknown) => String(d)) : [],
  );
  // The first of the month, and never before the activity started.
  const monthStart = `${today.slice(0, 7)}-01`;
  const start = monthStart > ACTIVITY_START ? monthStart : ACTIVITY_START;
  const missed: string[] = [];
  for (const cell of cells) {
    const date = cell?.date;
    if (typeof date !== "string") continue;
    if (date < start || date >= today) continue;
    if (cell?.score !== 0) continue;
    if (madeUp.has(date)) continue;
    missed.push(date);
  }
  return missed.sort().reverse();
}

/**
 * The streak: use a make-up card for a day that was missed, then redeem the tier it unlocked.
 */
async function workbuddyStreak(session: WorkBuddySession, report: string[], providerId: string): Promise<number> {
  let credits = 0;
// 3. The streak: use a make-up card for a day that was missed, then redeem
//    the tier the streak unlocked.
const streak = await workbuddyApi(session, `${GROWTH}/streak`, "GET", undefined, providerId);
const cards = Number(dataOf(streak.body)?.makeup_cards?.balance ?? 0);
const days = Number(dataOf(streak.body)?.streak?.days ?? 0);
if (cards > 0) {
  const heatmap = await workbuddyApi(session, `${GROWTH}/heatmap`, "GET", undefined, providerId);
  const broken = pickMissedDays(dataOf(heatmap.body), dataOf(streak.body)?.streak);
  for (const day of broken.slice(0, cards)) {
    const use = await workbuddyApi(session, `${GROWTH}/makeup-cards/use`, "POST", { target_date: day }, providerId);
    if (use.status >= 200 && use.status < 300) {
      report.push(`补登 ${day}`);
    } else {
      report.push(`补登 ${day} 失败：${use.body?.msg ?? `HTTP ${use.status}`}`);
    }
  }
}
const summary = await workbuddyApi(session, `${GROWTH}/redeem/summary`, "GET", undefined, providerId);
const tiers: Array<[string, string, string]> = [
  ["7d", "starter_status", "入门"],
  ["14d", "advanced_status", "进阶"],
  ["28d", "legendary_status", "巅峰"],
];
for (const [tier, key, label] of tiers) {
  const state = dataOf(summary.body)?.[key];
  // Only "claimed" and "locked" are known; anything else may be redeemable.
  if (!state || state === "claimed" || state === "locked") continue;
  const redeem = await workbuddyApi(session, `${GROWTH}/redeem`, "POST", { tier, client_token: clientToken() }, providerId);
  if (redeem.status >= 200 && redeem.status < 300) {
    const got = Number(dataOf(redeem.body)?.credit_granted ?? 0);
    credits += got;
    report.push(`连登兑换「${label}」+${got} 积分`);
  } else {
    report.push(`连登兑换「${label}」未解锁或失败：${redeem.body?.msg ?? `HTTP ${redeem.status}`}`);
  }
}
if (days > 0) report.push(`连签 ${days} 天`);

  return credits;
}

/**
 * The blind box. A draw cannot be undone, so only one is opened per run.
 */
async function workbuddyLottery(session: WorkBuddySession, report: string[], providerId: string): Promise<number> {
  let credits = 0;
// 4. The blind box. The endpoint needs the anti-replay token, and a draw
//    cannot be undone, so only one is opened per run.
const chances = await workbuddyApi(session, `${GROWTH}/lottery/chances`, "GET", undefined, providerId);
const balance = Number(dataOf(chances.body)?.balance ?? 0);
if (balance > 0) {
  const draw = await workbuddyApi(session, `${GROWTH}/lottery/draw`, "POST", { client_token: clientToken() }, providerId);
  if (draw.status >= 200 && draw.status < 300) {
    const prize = String(dataOf(draw.body)?.prize_name ?? dataOf(draw.body)?.prize ?? "未知");
    report.push(`开盲盒：${prize}${dataOf(draw.body)?.need_address ? "（实物奖，需自己填收件信息）" : ""}`);
  } else {
    report.push(`开盲盒失败：${draw.body?.msg ?? `HTTP ${draw.status}`}`);
  }
}

  return credits;
}

/**
 * The growth centre: the gifts, the tasks, the streak and the blind box.
 *
 * The order matters: the tasks hand out the lottery chances and the energy the
 * later steps use.
 */
async function workbuddyGrowthCentre(session: WorkBuddySession, report: string[], providerId: string): Promise<number> {
  let credits = 0;
  credits += await workbuddyTravel(session, report, providerId);
  credits += await workbuddyTasks(session, report, providerId);
  credits += await workbuddyStreak(session, report, providerId);
  credits += await workbuddyLottery(session, report, providerId);
  return credits;
}

/**
 * Take the WorkBuddy credits that are waiting.
 *
 * The session belongs to the provider, not to the region: every account of
 * the kind gets its own check-in.
 */
export async function runWorkBuddyBenefits(providerId = "workbuddy-cn"): Promise<BenefitOutcome> {
  const report: string[] = [];
  const session = loadWorkBuddySession(providerId);
  if (!session) {
    return { upstream: providerId, ok: false, credits: 0, report: ["未找到 WorkBuddy 登录态"], at: new Date().toISOString() };
  }
  let credits = 0;
  let signedIn: boolean | undefined;
  let statusUnavailable: boolean | undefined;
  try {
    const checkin = await workbuddyCheckin(session, report, providerId);
    credits += checkin.credits;
    signedIn = checkin.signedIn;
    statusUnavailable = checkin.statusUnavailable;
  } catch (e) {
    // The upstream never answered: today's check-in state is unknown, not
    // "not signed". Saying "not signed" is a claim we have no evidence for,
    // and the panel takes it as one.
    report.push(`异常：${(e as Error).message}`);
    statusUnavailable = true;
  }
  try {
    credits += await workbuddyGrowthCentre(session, report, providerId);
  } catch (e) {
    // The growth centre is a bonus on top of the check-in: its failure does
    // not change what we know about the check-in state.
    report.push(`异常：${(e as Error).message}`);
  }
  return { upstream: providerId, ok: true, credits, signedIn, statusUnavailable, report, at: new Date().toISOString() };
}
