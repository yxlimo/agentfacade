// lib/admin/upstreams/views.ts — 上游与账号的读视图。
//
// 面板与 /health 问的是同一批东西：哪个上游开着、它现在公布多少模型、
// 凭据是什么状态、账号上还剩多少、现在能不能接。这里只读、只翻形状，
// 答案本身从平台判定（lib/platform/platform-state.ts）与 kind 注册表来。

import { log } from "../../core/log.ts";
import { CredentialState, ProviderPolicy as ContractPolicy, UpstreamState } from "../../gen/agentfacade/admin/v1/admin_pb.ts";
import { isPlatform, platformOfAny } from "../../platform/platforms.ts";
import { accountsOfPlatform, policyOf, provider, setProviderEnabled } from "../../platform/providers.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
import { platformAvailability, type PlatformAvailability } from "../../platform/platform-state.ts";
import { loginActivity } from "../login.ts";
import { hasUsableCredential } from "../credentials.ts";
import { coolingOf, platformCooling, type CoolingInfo, type PlatformCooling } from "../upstream-state.ts";
import { policyEnum } from "../policy.ts";
import { peekHealthSnapshot } from "../../core/health-cache.ts";
import type { ProviderRow } from "../../platform/providers.ts";
import type { CredentialView, HealthSnapshot, QuotaView, ZcodeClaimSnapshot } from "../../upstream/provider-kinds.ts";
import { freshPlatformSnapshot } from "../../runtime/health.ts";
import { mergeQuotas } from "../../runtime/quota-rows.ts";
// The kinds register themselves; importing the file is what makes them known.
import "../../kinds/index.ts";
/** 上游的 id。现在有两种：平台 id（面板上的那一行），与账号行的 id。 */
/** A provider's id. The kind is not part of it: the table has the kind. */
export type UpstreamId = string;

/**
 * 这个 id 名下的账号行。
 *
 * 面板问的是**平台**（一行一个服务），适配器手里是**账号**（一行一份
 * 登录）。两种 id 都收：认得出来的平台就取它名下的账号，否则就当账号 id。
 *
 * 先认平台：账号 id 是从平台 id 起的（`minimax`、`minimax-2`），所以一个平台
 * 的第一个账号与平台同名 —— 先认平台才看得见同名的其他账号。
 */
function accountsFor(id: string): ProviderRow[] {
  if (isPlatform(id)) return accountsOfPlatform(id);
  const row = provider(id);
  return row ? [row] : [];
}

/**
 * 这个平台名下有几个账号有可领的活动额度。
 *
 * 只读快照（自动领取循环每半小时写一次），不在这里问上游 —— 面板打开时
 * 不能因此多打一个上游请求。快照里 offers 记的是「这一轮问到了几个可领」，
 * 所以问不到的那一格是 undefined，不能当成 0。
 *
 * 已经领到（claimed）与服务端说不能再领（already）的账号不算：它们的 offers
 * 可能是上一轮留下的，这轮再提醒只会是假的。
 */
export function claimableAccounts(rows: ProviderRow[]): number {
  return claimableClaims(rows).length;
}

/**
 * 活动名：几个账号都可领时，取 offer priority 最小的那个的名字。
 *
 * 名字来自快照里记下的投放名（marketing/touch 原话），不在这里编。
 * 没有可领的账号就是空串 —— 面板据此不显示提醒。
 */
export function claimableLabel(rows: ProviderRow[]): string {
  let best: ZcodeClaimSnapshot | null = null;
  for (const claim of claimableClaims(rows)) {
    if (!claim.offerName) continue;
    if (!best || Number(claim.offerPriority ?? 0) < Number(best.offerPriority ?? 0)) best = claim;
  }
  return best?.offerName ?? "";
}

/** 快照里「还提醒得上」的那几份领取结论。 */
function claimableClaims(rows: ProviderRow[]): ZcodeClaimSnapshot[] {
  const live = peekHealthSnapshot<HealthSnapshot>()?.data;
  if (!live) return [];
  const out: ZcodeClaimSnapshot[] = [];
  for (const row of rows) {
    if (row.kind !== "zcode") continue;
    const claim = live.zcode?.[row.id]?.claim;
    if (!claim || claim.offers === undefined || claim.offers <= 0) continue;
    if (claim.state === "claimed" || claim.state === "already") continue;
    out.push(claim);
  }
  return out;
}

/** 一个上游的开关状态。 */
export interface UpstreamSwitch {
  /** 现在在生效的值。开关是热的：面板改了，下一个请求就是新的。 */
  enabled: boolean;
}

/**
 * 打开或关掉一个账号。
 *
 * 开关在数据库的 provider.enabled 上，每次现读：写进去，下一个请求就是新的。
 */
export function setAccountEnabled(id: string, enabled: boolean): { ok: boolean; message: string } {
  const result = setProviderEnabled(id, enabled);
  if (!result.ok) return result;
  const row = provider(id);
  return {
    ok: true,
    message: `${row?.alias || id} 已${enabled ? "启用" : "关闭"}，已生效`,
  };
}

/**
 * 一个平台的地址。
 *
 * 面板上要看得见网关到底在跟谁说话：这个平台的基础地址。地址是平台的事，所以
 * 拿它名下随便哪个账号去问都是同一个（账号只是登录身份）。
 */
export function upstreamBaseUrl(id: string): string {
  const row = accountsFor(id)[0];
  const kind = row ? kindOf(row.kind) : null;
  return kind && row ? kind.baseUrl(row) : "";
}

/**
 * 这个平台的生效策略。
 *
 * 策略在平台层：它说的是「这个平台下的几个账号怎么选」，而一个账号自己没法
 * 决定要不要退到另一个账号。
 */
export function upstreamPolicy(id: string): ContractPolicy {
  return policyEnum(policyOf(id));
}

/**
 * 这个平台名下有几个账号。
 *
 * 数的是 provider 表的行 —— 账号模型里一行就是一个登录，所以这里不按平台自己
 * 的名单去数（那样同一个平台下的两个账号会被数成一个）。
 */
export function upstreamAccountCount(id: string): number {
  if (!isPlatform(id)) return accountsFor(id).length;
  return platformAvailability(id).accounts;
}

/**
 * 平台的区域。
 *
 * cn / global 是契约里写的两个。TokenRhythm、SenseNova 与书生·端砚没有区域
 * 之分（就一个站点）。
 */
export function upstreamRegion(id: string): string {
  // 两处数据源都要认：模板只有模拟端那五家，开放平台在表里。区域是平台的
  // 属性，跟着平台走 —— 账号行只是平台的一个入口。
  return platformOfAny(id)?.region ?? provider(id)?.region ?? "";
}

/** 一个平台现在公布几个模型。 */
export function upstreamModelCount(id: string): number {
  const row = accountsFor(id)[0];
  const kind = row ? kindOf(row.kind) : null;
  if (!row || !kind) return 0;
  return kind.models(row).length;
}
/* ------------------------------------------------------------------ *
 * 凭据
 * ------------------------------------------------------------------ */

/**
 * 一个平台的凭据状态。
 *
 * 凭据在账号上，所以平台报的是它名下那些账号里最好的那一份：有能用的就说
 * 能用，全都没有才说没有。要逐个看的话在账号列表里（ListAccounts）。
 *
 * 「能用的」指的是**能推理的那一份**：门户 cookie 与登录会话配了也发不出一个
 * 请求。七牛云只填了门户 cookie 时，这一层说的是「没有可用凭据」—— 与判定
 * （platform-state.ts）、与路由说的是同一个词。
 *
 * 各家上游的会话形状不一样，但状态字段是同一套，所以这里把它们抹平。
 */
export function upstreamCredential(id: string): CredentialView {
  if (!isPlatform(id)) {
    const row = provider(id);
    const view = row ? safeCredential(row) : null;
    return view ?? missingCredential("这个账号的凭据读不出来");
  }
  return upstreamCredentialOf(platformAvailability(id));
}

/** 一个平台的凭据状态（判定已经在手上了就用这个：不重读表）。 */
export function upstreamCredentialOf(availability: PlatformAvailability): CredentialView {
  const views = availability.rows.flatMap((row) => {
    const view = safeCredential(row);
    return view ? [{ row, view }] : [];
  });
  // 能推理的那一份优先：别的配了也发不出请求。
  const servingIds = new Set(availability.serving.map((row) => row.id));
  const serving = views.filter((entry) => servingIds.has(entry.row.id));
  const pick =
    serving.find((entry) => hasUsableCredential(entry.view.status)) ??
    serving[0] ??
    views.find((entry) => hasUsableCredential(entry.view.status)) ??
    views[0];
  if (!pick) return missingCredential("这个平台还没有账号");
  // 平台看着有凭据，但没有一个账号有能推理的那一份：那是「没有可用凭据」。
  if (!serving.length && hasUsableCredential(pick.view.status)) {
    return {
      ...pick.view,
      status: CredentialState.MISSING,
      detail: "没有可用凭据：在「平台」页填 API Key 或登录",
    };
  }
  return pick.view;
}

/** 一份「没有凭据」的样子。 */
function missingCredential(detail: string): CredentialView {
  return {
    kind: "session",
    status: CredentialState.MISSING,
    fingerprint: "",
    expiresAt: 0,
    remainingSec: 0,
    warning: false,
    detail,
    generation: 0,
  };
}

/** 一个账号的凭据状态。会话坏了就是读不出来，不抛。 */
function safeCredential(row: ProviderRow): CredentialView | null {
  const kind = kindOf(row.kind);
  if (!kind) return null;
  try {
    return kind.credential(row);
  } catch (e) {
    log.warn(`[ADMIN] 账号 ${row.id} 的凭据状态读不出来：${(e as Error)?.message}`);
    return {
      kind: "session",
      status: CredentialState.ERROR,
      fingerprint: "",
      expiresAt: 0,
      remainingSec: 0,
      warning: false,
      detail: "凭据状态读不出来，重新登录一次",
      generation: 0,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 余额
 * ------------------------------------------------------------------ */

/**
 * 一个账号的额度。
 *
 * 三样东西各是各的，**不能相加**：余额（钱）、积分（点数）、套餐额度
 * （按窗口的百分比）。后端把能拿到的都放上来，前端按有哪个显示哪个。
 *
 * 哪一样是哪个，由 kind 注册表说（lib/kinds.ts）。
 */

/**
 * 一份额度属于谁：只看账号行。
 *
 * kind 只负责「这家平台怎么读快照」，账号 id、平台 id、名字这三样都属于账号行
 * 本身 —— 让每个 kind 各写一遍，迟早有一家写错（2026-11-09：四个 kind 把平台
 * id 填成了账号 id，面板把「8」当成上游，刷新额度问错了范围）。
 */
function withRowIdentity(row: ProviderRow, view: QuotaView): QuotaView {
  return {
    ...view,
    upstreamId: row.platform,
    accountId: row.id,
    accountName: row.alias ?? "",
  };
}

/**
 * 一个上游的额度，每个账号一条。
 *
 * TokenRhythm 有好几个租户，所以是「几条」而不是一条。
 *
 * `fresh` 的时候先问一遍平台：面板要看现数时才用，不然就用缓存里的。
 */
export async function upstreamQuotas(id: string, fresh = false, force = false): Promise<QuotaView[]> {
  const rows = accountsFor(id);
  if (!rows.length) return [];
  const snapshot = fresh
    ? await freshPlatformSnapshot(id, force)
    : peekHealthSnapshot<HealthSnapshot>()?.data ?? null;
  if (!snapshot) return [];
  const out: QuotaView[] = [];
  for (const row of rows) {
    const kind = kindOf(row.kind);
    if (!kind) continue;
    out.push(...kind.quotas(row, snapshot).map((view) => withRowIdentity(row, view)));
  }
  return out;
}

/** 一个上游的额度，合并成一条。上游列表用它。 */
export function upstreamQuota(id: UpstreamId): QuotaView | null {
  return mergeQuotas(upstreamQuotasCached(id));
}

/** 从快照里取一个 Provider 的额度，不问上游。 */
function upstreamQuotasCached(id: string): QuotaView[] {
  const snapshot = peekHealthSnapshot<HealthSnapshot>()?.data ?? null;
  if (!snapshot) return [];
  const out: QuotaView[] = [];
  for (const row of accountsFor(id)) {
    const kind = kindOf(row.kind);
    if (!kind) continue;
    out.push(...kind.quotas(row, snapshot).map((view) => withRowIdentity(row, view)));
  }
  return out;
}
/* ------------------------------------------------------------------ *
 * 上游现在能不能接
 * ------------------------------------------------------------------ */

/**
 * 这个上游的额度用尽了吗？
 *
 * 判据（都用 /health 的缓存，不去打上游）：
 *
 *   minimax      账户余额 ≤ 0。钱、券、赠金都算在 available 里。
 *   qoder        套餐额度用尽。**加购的那一池不算数** —— 上游在套餐用尽时
 *                会把活动藏起来（之前踩过这个坑），所以套餐这一池才是要紧
 *                的；两池都空当然也是用尽。
 *   workbuddy    今天的签到积分没了。
 *   tokenrhythm  钱包里没钱了。
 *   sensenova    每个能服务模型的积分池都空了。
 *   intern-ai    墨点余额没了，或者 5 小时 / 7 天的窗口用满了。
 *
 * 读不到数据就说「不知道」：null 不算用尽。
 */
export function outOfCredits(id: string): boolean {
  const rows = accountsFor(id).filter((row) => row.enabled);
  const snapshot = peekHealthSnapshot<HealthSnapshot>()?.data ?? null;
  if (!snapshot || !rows.length) return false;
  // 一个平台名下有几个账号：只要有一个还有钱，这个平台就还没用完。
  return rows.every((row) => {
    const kind = kindOf(row.kind);
    return kind ? kind.outOfCredits(row, snapshot) : false;
  });
}

/** 一个账号自己的状态（不看别的账号）。 */
function accountState(row: ProviderRow, cooling?: Map<string, CoolingInfo>): UpstreamState {
  if (!row.enabled) return UpstreamState.DISABLED;
  const activity = loginActivity(row.id);
  if (activity.loggingIn) return UpstreamState.LOGGING_IN;
  const credential = safeCredential(row);
  if (!credential) return UpstreamState.NO_CREDENTIAL;
  if (credential.status === CredentialState.ERROR) return UpstreamState.CREDENTIAL_REJECTED;
  if (!hasUsableCredential(credential.status)) {
    // 登录被拒过：面板上要说的是「被拒了」—— 用户能照着改密码。
    if (activity.rejected) return UpstreamState.CREDENTIAL_REJECTED;
    if (credential.status === CredentialState.EXPIRED) return UpstreamState.CREDENTIAL_EXPIRED;
    return UpstreamState.NO_CREDENTIAL;
  }
  if (outOfCredits(row.id)) return UpstreamState.OUT_OF_CREDITS;
  // 冷却只是暂时的绕开：额度用尽是更持久的原因，所以额度先说。
  if (coolingOf(row.id, cooling).untilMs > 0) return UpstreamState.COOLING;
  return UpstreamState.READY;
}

/**
 * 这个上游现在能不能接请求。
 *
 * 判定住在 lib/platform/platform-state.ts —— 路由、目录、/health 与面板问的是
 * 同一件事，必须是同一个答案。这里只把它的话翻成契约里的枚举。
 *
 * 翻的时候有一层细的：判定说「没有可用凭据」，面板还要能分出正在登录、
 * 登录被拒、凭据过期 —— 三件事要人做的东西不一样。那是账号上的事，判定
 * 不记，所以这里补一层；补的只是「为什么没有凭据」，不会把「没有凭据」
 * 说成别的。
 */
export function upstreamState(id: UpstreamId): UpstreamState {
  if (!isPlatform(id)) {
    // 账号 id：只问那一个账号。
    const row = provider(id);
    return row ? accountState(row) : UpstreamState.NO_CREDENTIAL;
  }
  return upstreamStateOf(platformAvailability(id));
}

/** 判定已经在手上了就用这个：不重读表。 */
export function upstreamStateOf(availability: PlatformAvailability): UpstreamState {
  switch (availability.state) {
    case "no_account":
      // 平台上一个账号都没有：没有凭据可谈。面板靠 accountCount 分得出
      // 「没有账号」与「没有凭据」这两件事。
      return UpstreamState.NO_CREDENTIAL;
    case "accounts_off":
      return UpstreamState.DISABLED;
    case "no_credential":
      return credentialTrouble(availability.rows) ?? UpstreamState.NO_CREDENTIAL;
    case "credential_expired":
      // 契约里有「登录过期了」这一档：会话型平台的会话过期就是它。但过期不等于
      // 用户现在该去重登：手上还有一次刚被拒的登录，面板要说的是「被拒了」（照着
      // 改密码），还在窗口里等的那次更该说「正在登录」。这两件事都比「过期」更近、
      // 更该让人看见，所以先问它们，问不出才落到过期。
      return credentialTrouble(availability.rows) ?? UpstreamState.CREDENTIAL_EXPIRED;
    case "credential_unknown":
      // 契约里没有「凭据读不出来」这一档（这一档说的是网关自己读不出凭据，
      // 不是「没登录」）。状态这一档只能说「没有可用凭据」，面板看得到的是
      // 凭据那一行的详情与这一行的状态说明。
      return UpstreamState.NO_CREDENTIAL;
    case "out_of_credits":
      return UpstreamState.OUT_OF_CREDITS;
    case "cooling":
      return UpstreamState.COOLING;
    case "queued":
      // 契约里有这一档了（排队不是冷却）：面板拿它把绿色换成「排队中」。
      return UpstreamState.QUEUED;
    case "ready":
      return UpstreamState.READY;
  }
}

/**
 * 「没有可用凭据」背后的那件更细的事。
 *
 * 判定只说「没有凭据」；面板要能说出是正在登录、登录被拒，还是凭据过期 ——
 * 三件事要人做的东西不一样。
 *
 * 只看开着的账号：关着的账号说什么都与这个平台无关。
 */
function credentialTrouble(rows: ProviderRow[]): UpstreamState | null {
  let expired = false;
  for (const row of rows) {
    if (!row.enabled) continue;
    const activity = loginActivity(row.id);
    if (activity.loggingIn) return UpstreamState.LOGGING_IN;
    // 登录被拒过：面板上要说的是「被拒了」—— 用户能照着改密码。
    if (activity.rejected) return UpstreamState.CREDENTIAL_REJECTED;
    const view = safeCredential(row);
    if (!view) continue;
    if (view.status === CredentialState.ERROR) return UpstreamState.CREDENTIAL_REJECTED;
    if (view.status === CredentialState.EXPIRED) expired = true;
  }
  return expired ? UpstreamState.CREDENTIAL_EXPIRED : null;
}

/**
 * 这个上游的冷却信息：面板看的那几个数。
 *
 * 算的事在 lib/admin/upstream-state.ts，这里只把账号与快照喂给它。
 */
export function upstreamCooling(id: UpstreamId): PlatformCooling {
  const rows = accountsFor(id);
  const snapshot = peekHealthSnapshot<HealthSnapshot>()?.data ?? null;
  return platformCooling({ rows, snapshot });
}
