// lib/minimax/checkin.ts — the daily sign-in of the MiniMax Code account.
//
// The protocol comes from the simulated client (MiniMax-AI/minimax-code):
//   packages/tui/src/checkin/http-gateway.ts        the two endpoints
//   packages/tui/src/runtime/public-gateway.ts       how the request is built
//
//   GET  {public gateway}/minimax-cloud/api/v1/signin/status
//   POST {public gateway}/minimax-cloud/api/v1/signin/claim   body {}
//
// The answer is a panel of seven days. A day that is claimable gives points;
// the first day of a fresh streak gives a bonus on top. The claim is
// idempotent: claiming twice reports "already claimed" rather than failing.
// Both the panel (a today-marked day at status 3) and the claim reply
// (claim_result 2) can say today is already done, and both count as signed in.
//
// The fetch targets below are not user input: the origin comes from
// publicGatewayOrigin() — a config table with two fixed defaults, overridable
// only by the operator's own settings (MINIMAX_PUBLIC_GATEWAY /
// MINIMAX_API_BASE), which is the documented way a self-test aims the
// sign-in at a fake upstream.

import { log } from "../core/log.ts";
import { createHash } from "node:crypto";
import { configString } from "../system/config.ts";
import { readCredential } from "./auth.ts";
import type { Json } from "../core/json.ts";
import { regionKey, resolveHost } from "./hosts.ts";
import type { BenefitOutcome } from "../upstream/provider-kinds.ts";

/**
 * The public gateway per region — the defaults, not the whole story.
 *
 * Both entries are required by resolveHost, so a table that loses one does not
 * compile rather than sending a region's sign-in to the other platform.
 *
 * The two settings that override them are named in publicGatewayOrigin. The
 * LLM gateway is a different host.
 */
const PUBLIC_GATEWAYS: Record<"cn" | "en", string> = {
  cn: "https://agent.minimaxi.com",
  en: "https://agent.minimax.io",
};

const STATUS_PATH = "/minimax-cloud/api/v1/signin/status";
const CLAIM_PATH = "/minimax-cloud/api/v1/signin/claim";

/** Day states, as the simulated client reads them. */
export const SIGNIN_UPCOMING = 1;
export const SIGNIN_CLAIMABLE = 2;
export const SIGNIN_CLAIMED = 3;
export const SIGNIN_DISABLED = 4;

/** Claim results. */
export const CLAIM_CLAIMED = 1;
export const CLAIM_ALREADY_CLAIMED = 2;

export interface SigninDay {
  day_no: number;
  points: number;
  bonus_points?: number;
  status: number;
  is_today: boolean;
}

export interface SigninPanel {
  scene: number;
  days: SigninDay[];
}

export interface SigninClaim {
  claim_id: string;
  claim_result: number;
  day_no: number;
  points: number;
  expire_at_ms: number;
  panel?: SigninPanel;
}

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

/**
 * The language the client asks its answers in: the international region's own,
 * Chinese for the home one. Derived from regionKey so the spelling of the
 * region is read the same way the hosts are.
 */
function regionLanguage(region: string): "en" | "zh" {
  return regionKey(region) === "en" ? "en" : "zh";
}

/** The client version the simulated client puts in the query string. */
const APP_VERSION = configString("MINIMAX_APP_VERSION", "5.2.0");
const REGION = configString("MINIMAX_REGION", "cn");

/**
 * Where the public gateway is.
 *
 * Two settings, in the order resolveHost reads them. `MINIMAX_PUBLIC_GATEWAY`
 * moves this host alone — the panel's sign-in button is the one path the
 * gateway walks on its own, so a self-test has to be able to aim it without
 * moving the rest. `MINIMAX_API_BASE` moves the whole MiniMax surface, this
 * host included: a scan that points the balance and the points at a fake
 * upstream must not leave the sign-in walking to the real platform.
 *
 * Empty keeps the region's default, and the regions stay apart because the
 * platform keeps them apart: `agent.minimaxi.com` for `cn`, `.io` elsewhere.
 * Set, one value serves both regions — whoever points it somewhere sends both
 * there.
 *
 * `region` is the raw region, as the setting or the account record spells it;
 * the spelling is normalised once, in resolveHost.
 */
export function publicGatewayOrigin(region = REGION): string {
  return resolveHost({
    setting: "MINIMAX_PUBLIC_GATEWAY",
    shared: "MINIMAX_API_BASE",
    defaults: PUBLIC_GATEWAYS,
    region,
  });
}

/**
 * The request, built the way the simulated client builds it.
 *
 * The attribution headers (yy / x-timestamp / x-signature) are wire-protocol
 * constants shared by the first-party clients. They say "this request came
 * from a MiniMax client" — they are not credentials: the authorization is the
 * bearer token on the same request.
 *
 * What the desktop client sends, for the record (measured 2026-10-24 by
 * reading its asar; the desktop is 3.1.3, the CLI this file follows is 5.2.0):
 *
 *   client            desktop / mcode       (ours: mcode)
 *   browser_name      Chrome / mcode        (ours: mcode)
 *   os_name           Windows / process.platform
 *   desktop_version   3.1.3 / 5.2.0         (ours: the CLI's)
 *   device_id         8 random digits       (ours: 0)
 *   uuid, op_ticket, screen_*   present / absent
 *   User-Agent        "MiniMaxAgent <Chrome UA>" / "MiniMaxCode"
 *   Origin, Referer   present / absent
 *
 * The signature is byte-for-byte the same on both, and the sign-in endpoint
 * does not check the attribution: the status and the claim answer the same
 * for either. The differences only tell the platform which client it is
 * talking to. If the platform ever starts keying the sign-in off them, the
 * desktop's values are the ones to copy.
 */
export function buildRequest(
  path: string,
  method: "GET" | "POST",
  token: string,
  userId: string,
  region: string,
  nowMs: number,
  // 有的接口带真请求体，而签名把请求体算进去，所以请求体得由调用方给，
  // 不能一律写 "{}"。查询参数不放这里：客户端自己的请求就是那几个固定的
  // 归因参数，多一个参数就是客户端不会做的事
  payload?: string,
): { url: string; body?: string; headers: Record<string, string> } {
  const origin = publicGatewayOrigin(region);
  const url = new URL(`${origin}${path}`);
  const language = regionLanguage(region);
  url.search = new URLSearchParams({
    device_platform: "web",
    biz_id: "3",
    app_id: "3001",
    version_code: "22201",
    is_desktop: "1",
    desktop_version: APP_VERSION,
    unix: String(nowMs),
    timezone_offset: String(new Date().getTimezoneOffset() * -60),
    sys_language: language,
    lang: language,
    device_id: "0",
    os_name: process.platform,
    browser_name: "mcode",
    user_id: userId || "0",
    client: "mcode",
  }).toString();

  const body = payload ?? (method === "POST" ? "{}" : undefined);
  const signatureBody = body ?? "";
  const yyBody = body ?? "{}";
  const second = Math.floor(nowMs / 1000);
  const pathWithSearch = `${url.pathname}${url.search}`;
  return {
    url: url.toString(),
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "MiniMaxCode",
      Authorization: `Bearer ${token}`,
      yy: md5(`${encodeURIComponent(pathWithSearch)}_${yyBody}${md5(String(nowMs))}ooui`),
      "x-timestamp": String(second),
      "x-signature": md5(`${second}I*7Cf%WZ#S&%1RlZJ&C2${signatureBody}`),
    },
  };
}

/** The user id the simulated client asks for: GET /v1/api/user/info. */
async function fetchUserId(token: string, region: string): Promise<string> {
  const now = Date.now();
  const url = new URL(`${publicGatewayOrigin(region)}/v1/api/user/info`);
  const language = regionLanguage(region);
  url.search = new URLSearchParams({
    device_platform: "mcode",
    biz_id: "3",
    app_id: "3001",
    version_code: "22201",
    unix: String(now),
    timezone_offset: String(new Date().getTimezoneOffset() * -60),
    sys_language: language,
    lang: language,
    device_id: "0",
    os_name: process.platform,
    browser_name: "mcode",
    user_id: "0",
    client: "mcode",
  }).toString();
  const second = Math.floor(now / 1000);
  try {
    // pi-lens-ignore: ts-ssrf -- url is built by this module from the fixed MiniMax endpoint and the account's region
    const res = await fetch(url.toString(), {
      headers: {
        Accept: "application/json",
        "User-Agent": "MiniMaxCode",
        Authorization: `Bearer ${token}`,
        "x-timestamp": String(second),
        "x-signature": md5(`${second}I*7Cf%WZ#S&%1RlZJ&C2`),
      },
    });
    const body: Json | null = await res.json().catch(() => ({}));
    // `realUserID` is the account id the client sends in the query. The
    // other one, `userID`, is a different id -- sending it comes back as
    // "invalid timezone_id", because the platform looks the account's
    // timezone up by it.
    return String(body?.data?.userInfo?.realUserID ?? "");
  } catch {
    return "";
  }
}

export interface CheckinResult {
  status: number;
  body: Json | null;
}

async function call(
  path: string,
  method: "GET" | "POST",
  token: string,
  userId: string,
  region: string,
): Promise<CheckinResult> {
  const request = buildRequest(path, method, token, userId, region, Date.now());
  try {
    // pi-lens-ignore: ts-ssrf -- request.url is built by buildRequest from the same fixed endpoint, no caller input
    const res = await fetch(request.url, {
      method,
      headers: request.headers,
      body: request.body,
    });
    const text = await res.text();
    let body: Json | null = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text.slice(0, 300) };
    }
    return { status: res.status, body };
  } catch (e) {
    return { status: 0, body: { msg: (e as Error).message } };
  }
}

/** The sign-in panel of the account. */
export async function minimaxCheckinStatus(
  token: string,
  userId = "",
  region = REGION,
): Promise<{ status: number; panel: SigninPanel | null; raw: Json | null }> {
  const res = await call(STATUS_PATH, "GET", token, userId, region);
  const panel = res.body?.data ?? null;
  return { status: res.status, panel, raw: res.body };
}

/** Claim the day that is claimable. */
export async function claimMiniMaxCheckin(
  token: string,
  userId = "",
  region = REGION,
): Promise<{ status: number; claim: SigninClaim | null; raw: Json | null }> {
  const res = await call(CLAIM_PATH, "POST", token, userId, region);
  return { status: res.status, claim: res.body?.data ?? null, raw: res.body };
}

/** The day that can be claimed today, if there is one. */
export function claimableDay(panel: SigninPanel | null): SigninDay | null {
  if (!panel?.days?.length) return null;
  return panel.days.find((d) => d.status === SIGNIN_CLAIMABLE) ?? null;
}

/** Has today's sign-in already been claimed? */
export function claimedToday(panel: SigninPanel | null): boolean {
  if (!panel?.days?.length) return false;
  const today = panel.days.find((d) => d.is_today);
  return today?.status === SIGNIN_CLAIMED;
}

/**
 * How many days in a row.
 *
 * The panel is a seven-day cycle that starts today, so the days before today
 * are the ones already done. Counted backwards from today, the same way the
 * official client counts it.
 */
export function streak(panel: SigninPanel | null): number {
  if (!panel?.days?.length) return 0;
  const sorted = [...panel.days].sort((a, b) => a.day_no - b.day_no);
  const todayIndex = sorted.findIndex((d) => d.is_today);
  if (todayIndex < 0) return 0;
  const todayStatus = sorted[todayIndex]?.status;
  let index =
    todayStatus === SIGNIN_CLAIMED
      ? todayIndex
      : todayStatus === SIGNIN_CLAIMABLE
        ? todayIndex - 1
        : -1;
  if (index < 0) return 0;
  let count = 0;
  for (; index >= 0; index -= 1) {
    if (sorted[index]?.status !== SIGNIN_CLAIMED) break;
    count += 1;
  }
  return count;
}

/**
 * The daily sign-in of the MiniMax Code account.
 *
 * The token is the account's own: the one the desktop app stored, or the one
 * this gateway logged in with. Both work — the platform only looks at the
 * bearer token.
 */
export async function runMiniMaxBenefits(providerId = "minimax"): Promise<BenefitOutcome> {
  const upstream = providerId;
  const report: string[] = [];
  let token = "";
  let region = REGION;
  try {
    const credential = await readCredential(providerId);
    token = credential.accessToken;
    region = credential.region || REGION;
  } catch {
    return {
      upstream,
      ok: false,
      credits: 0,
      report: ["未找到 MiniMax 登录态"],
      at: new Date().toISOString(),
    };
  }
  if (!token) {
    return {
      upstream,
      ok: false,
      credits: 0,
      report: ["未找到 MiniMax 登录态"],
      at: new Date().toISOString(),
    };
  }
  const userId = await fetchUserId(token, region);
  const status = await minimaxCheckinStatus(token, userId, region);
  if (status.status !== 200 || !status.panel) {
    report.push(`查签到状态失败（HTTP ${status.status}）`);
    return { upstream, ok: false, credits: 0, report, at: new Date().toISOString() };
  }
  const panel = status.panel;
  const days = panel.days?.length ?? 0;
  log.info(
    `[BENEFITS] ${upstream}: sign-in panel, ${days} day(s), scene ${panel.scene}` +
      (claimedToday(panel) ? ", today claimed" : claimableDay(panel) ? ", today claimable" : ""),
  );
  if (claimedToday(panel)) {
    // The panel itself says today is done: day with is_today and status 3.
    report.push("今日已签到");
    report.push(`连签 ${streak(panel)} 天`);
    return { upstream, ok: true, credits: 0, signedIn: true, report, at: new Date().toISOString() };
  }
  const day = claimableDay(panel);
  if (!day) {
    report.push("今天没有可签到的那一天");
    return { upstream, ok: true, credits: 0, report, at: new Date().toISOString() };
  }
  const claim = await claimMiniMaxCheckin(token, userId, region);
  if (claim.status !== 200 || !claim.claim) {
    report.push(`签到失败（HTTP ${claim.status}）`);
    return { upstream, ok: false, credits: 0, report, at: new Date().toISOString() };
  }
  if (claim.claim.claim_result === CLAIM_ALREADY_CLAIMED) {
    // claim_result 2 is the platform's "today was already taken": the sign-in
    // landed, just not from this request.
    report.push("今日已领过");
    return { upstream, ok: true, credits: 0, signedIn: true, report, at: new Date().toISOString() };
  }
  const points = Number(claim.claim.points ?? day.points ?? 0);
  const bonus = Number(day.bonus_points ?? 0);
  report.push(`签到 +${points} 点${bonus ? `（含奖励 ${bonus}）` : ""}`);
  report.push(`连签 ${streak(claim.claim.panel ?? panel)} 天`);
  return { upstream, ok: true, credits: points, signedIn: true, report, at: new Date().toISOString() };
}
