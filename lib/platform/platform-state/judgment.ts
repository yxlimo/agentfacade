// lib/platform/platform-state/judgment.ts — 判一个平台：账号、凭据、额度、冷却、排队。
//
// 判定要用的表与快照由 availability.ts 读好传进来；这里只管判，判完把结果连同
// 「哪个账号在冷却、哪个账号见底」一起交回去。
//
// 状态词与判定顺序的理由写在 lib/platform/platform-state.ts 的文件头 —— judge 里说的
// 「本文件开头」指的就是那一份（排队那一档只改显示，理由也在那）。

import { authLog } from "../../account/auth-log.ts";
import type { CatalogModel } from "../../catalog/catalog-models.ts";
import { recentUpstreamFailures } from "../../core/upstream-failures.ts";
import { dataDir } from "../../core/paths.ts";
// 那张表在 lib/upstream，快照的形状在这一层（lib/platform/health-snapshot.ts）。
// 前者是上游种类的契约，后者是平台行的状态 —— 判定要的都只是「这一行现在能不能用」。
import { kindOf } from "../../upstream/kind-registry.ts";
import type { HealthSnapshot } from "../health-snapshot.ts";
import type { ProviderRow } from "../../platform/providers.ts";
import type { Platform } from "../../platform/platforms.ts";
import { deadSession } from "../../account/dead-sessions.ts";
import { CredentialState } from "../../gen/agentfacade/admin/v1/admin_pb.ts";
import {
  hasUsableCredential,
  inferenceCredentialsOf,
  type CredentialRow,
} from "../credentials.ts";
import type { PlatformAvailability } from "./availability.ts";
import { accountRecoveryAtMs, type PlatformState } from "./state.ts";

/**
 * 一个账号的推理凭据现在怎么样。
 *
 * 四种：
 *
 *   ok        有能用的推理凭据
 *   missing   压根没有推理凭据（要人去面板上填 key 或者登录）
 *   expired   有，但过期了或被平台拒了（等人刷新或重新登录）
 *   unknown   读不出来 —— 网关自己的故障，不是运维没配好
 */
interface CredentialVerdict {
  state: "ok" | "missing" | "expired" | "unknown";
  /** 平台拒过这份会话：重新授权才有新的，等刷新没有用。 */
  refused: boolean;
}

/**
 * 这个账号的推理凭据现在怎么样。
 *
 * 读凭据抛异常不是「没有凭据」：那是网关自己的故障，不是运维没配好。当成
 * 「不知道」—— 不进 usable（不可验证的账号不该被派发挑中），但仍算这个平台
 * 名下有账号（不能因为网关自己读不出就说平台没配好）。读不出来这件事要落进
 * auth.log（数据卷里）：凭据的毛病要留痕。
 */
function credentialVerdictOf(row: ProviderRow): CredentialVerdict {
  let credentials: CredentialRow[];
  try {
    credentials = inferenceCredentialsOf(row.id);
  } catch (e) {
    authLog(dataDir(), `读 ${row.id} 的凭据失败`, (e as Error)?.message ?? String(e ?? ""));
    return { state: "unknown", refused: false };
  }
  if (!credentials.length) return { state: "missing", refused: false };
  if (credentials.some((c) => hasUsableCredential(c.status))) return { state: "ok", refused: false };
  // 有推理凭据但用不了：过期了。被平台拒过的会话也是过期（它已经作废了，
  // 重新授权才有新的）—— 两者要人做的事不一样，所以把「被拒」单独记下来。
  const dead = credentials.filter((c) => c.status === CredentialState.EXPIRED);
  if (!dead.length) return { state: "missing", refused: false };
  return { state: "expired", refused: dead.some((c) => Boolean(deadSession(c.id))) };
}

/**
 * 平台的模型目录。
 *
 * 目录是**平台**的，不是账号的：同一个平台下两个账号服务同一批模型。所以拿
 * 平台名下的第一个账号问 kind 要目录 —— 它要的是「这个平台是哪个区域」，
 * 账号之间的差别不影响。
 *
 * 为什么随便哪个账号都行：今天每个 kind 的 models() 只看平台（WorkBuddy 与
 * Qoder 看的是区域，其余是写死的清单），不看账号。所以 accounts[0] 只是要一
 * 个**确定**的答案（它是权重最大的那个），而不是因为它比别人强。改权重不会
 * 改目录 —— 目录跟着平台走。
 *
 * 声明过、目录里却没有的模型也补进来（见 declaredModels）。元数据不知道就不写
 * —— 目录没给，猜一个上下文长度等于对客户端撒谎。
 */
function platformCatalog(
  platform: Platform,
  accounts: ProviderRow[],
  declared: Map<string, string[]>,
): CatalogModel[] {
  const kind = kindOf(platform.kind);
  if (!kind || !accounts.length) return [];
  const models = [...kind.models(accounts[0])];
  for (const id of declared.get(platform.id) ?? []) {
    if (!models.some((m) => m.id === id)) {
      models.push({ id, displayName: id, reasoning: false, toolCall: false });
    }
  }
  return models;
}

/**
 * 这个平台的账号最早什么时候能接请求；null = 不知道。
 *
 * 额度用尽时看每个账号的额度什么时候回来（见 accountRecoveryAtMs）；冷却中的
 * 只看冷却 —— 那时它们不是「额度用尽」，把额度那一档算进来会说早。
 *
 * 一个已知时刻都没有就是 null：不拿固定时长冒充。
 */
function recoveryTime(
  rows: ProviderRow[],
  allSpent: boolean,
  cooldowns: Map<string, number>,
  snapshot: HealthSnapshot | null,
  now: number,
): number | null {
  const times = rows
    .map((row) => {
      if (allSpent) return accountRecoveryAtMs(row, snapshot, cooldowns, now);
      const cooling = cooldowns.get(row.id) ?? 0;
      return cooling > now ? cooling : 0;
    })
    .filter((at) => at > now);
  return times.length ? Math.min(...times) : null;
}

/**
 * 这个账号的额度什么时候回来；null = 不知道。
 *
 * 与 accountRecoveryAtMs 是同一个答案，只是把 0 说成 null —— 派发那边的表用
 * null 表示「见底了，但不知道什么时候回来」（见 PlatformAvailability.spent）。
 */
function creditRecoveryAt(
  row: ProviderRow,
  snapshot: HealthSnapshot | null,
  cooldowns: Map<string, number>,
  now: number,
): number | null {
  const at = accountRecoveryAtMs(row, snapshot, cooldowns, now);
  return at > 0 ? at : null;
}

/** 一句给日志用的话：这个平台为什么（不）能接请求。 */
function reasonOf(
  state: PlatformState,
  platformId: string,
  accounts: number,
  on: number,
  usable: number,
  unreadable: number,
  normal: number,
): string {
  const base = ((): string => {
    switch (state) {
      case "no_account":
        return `平台 ${platformId} 还没有账号`;
      case "accounts_off":
        return `平台 ${platformId} 的 ${accounts} 个账号都关着`;
      case "no_credential":
        return `平台 ${platformId} 的 ${on} 个开着的账号都没有可用凭据`;
      case "credential_expired":
        return `平台 ${platformId} 的凭据过期了`;
      case "credential_unknown":
        return `平台 ${platformId} 的凭据读不出来`;
      case "out_of_credits":
        return `平台 ${platformId} 的额度用尽`;
      case "cooling":
        return `平台 ${platformId} 当前没有可用的账号（有账号处于冷却）`;
      case "queued":
        return `平台 ${platformId} 最近每次请求都被上游排进队列（排队不冷却账号）`;
      case "ready":
        return `平台 ${platformId} 有 ${usable} 个账号能接请求`;
    }
  })();
  // 有正常账号混着时，把读不出来的那几个说清楚：它们不派发，但它们在。
  // 全都是读不出来的时候不用再说一遍 —— 上面那句已经说了。
  return unreadable > 0 && normal > 0
    ? `${base}（另有 ${unreadable} 个账号的凭据读不出来）`
    : base;
}

/** 「最近都在排队」看多久：十分钟。够短到上游一放行就能变回就绪，够长到两天里
 * 那 116 次都落得进来。 */
const QUEUE_WINDOW_MS = 10 * 60_000;

/**
 * 至少几次排队才算「每次」。
 *
 * 单位是**请求**，不是上游尝试：一次请求在重试循环里可能打了上游两次，那仍然
 * 只是「调用方有一次没拿到答复」。所以这个数说的是「最近至少两次请求都没出去」。
 *
 * 一次不算：偶发一次排队是正常的，上游一放行就过去了，拿它报警等于让每个平台
 * 都常驻一个「排队中」。两次以上、而且中间一次成功也没有，才是「这个平台现在
 * 根本发不出去」。
 */
const QUEUE_MIN_ATTEMPTS = 2;

/**
 * 这个平台最近是不是每次都被上游排进队列。
 *
 * 判据是「最近的每一个记录都是排队」—— 记录里有一条成功就不是：这个平台发得
 * 出去，只是时不时要等。
 *
 * 只看最近那几次（lib/core/upstream-failures.ts，最多 20 条）与窗口内的：排队是会
 * 过去的，拿两小时前的排队说事就是一个永远摘不掉的黄灯。
 */
function queuedEveryTime(platform: string, now: number): boolean {
  const recent = recentUpstreamFailures(platform, QUEUE_WINDOW_MS, now);
  if (recent.length < QUEUE_MIN_ATTEMPTS) return false;
  return recent.every((one) => one.kind === "queued");
}

/** 判一个平台：账号、凭据、额度、冷却，一次说完。 */
export function judge(
  platform: Platform,
  accounts: ProviderRow[],
  cooldowns: Map<string, number>,
  snapshot: HealthSnapshot | null,
  declared: Map<string, string[]>,
  now: number,
): PlatformAvailability {
  const on = accounts.filter((row) => row.enabled);
  // 凭据那一层：每个账号的推理凭据现在怎么样。
  const verdicts = new Map<string, CredentialVerdict>();
  for (const row of on) verdicts.set(row.id, credentialVerdictOf(row));
  const verdictOf = (row: ProviderRow): CredentialVerdict =>
    verdicts.get(row.id) ?? { state: "missing", refused: false };
  // 有能用的推理凭据的账号：会话只用来问额度的那些平台（门户 cookie、登录
  // 账号）不算 —— 配了它们也发不出一个请求。
  const ready = on.filter((row) => verdictOf(row).state === "ok");
  // 凭据读不出来的账号：仍算这个平台名下有账号（不能因为网关自己读不出就说平
  // 台没配好），但它们不进 usable —— 不可验证的账号不该被派发挑中。
  const unreadable = on.filter((row) => verdictOf(row).state === "unknown");
  // 推理凭据在，但它过期了或被拒了。
  const expired = on.filter((row) => verdictOf(row).state === "expired");
  // serving = 名下有账号、开着、而且有推理凭据（或者凭据读不出来 —— 那是网关
  // 自己的事，不是平台没配好）。
  const serving = on.filter((row) => {
    const state = verdictOf(row).state;
    return state === "ok" || state === "unknown";
  });
  // 额度用尽是按账号判的：平台上还有一个账号有额度，这个平台就还能接。
  const spent = (row: ProviderRow): boolean => {
    const kind = kindOf(row.kind);
    return Boolean(snapshot && kind && kind.outOfCredits(row, snapshot));
  };
  // 冷却表读进来的都是还没过期的（过期的行不等于是冷却中）。
  const cooling = (row: ProviderRow): boolean => cooldowns.has(row.id);
  const usable = ready.filter((row) => !spent(row) && !cooling(row));
  const allSpent = ready.length > 0 && ready.every(spent);
  // 逐个账号说清「谁接不了、到什么时候」：派发是按账号回答的（单一策略问的
  // 就是权重最大的那个账号接不接得了），平台那一档的 untilMs 回答不了这个。
  //
  // 冷却是这张表里这个平台名下账号的那几行（派发问的就是它们）；见底只算
  // 凭据能用的那些账号 —— 凭据读不出来的账号连「有没有额度」都谈不上。
  const coolingUntil = new Map<string, number>();
  for (const row of accounts) {
    const until = cooldowns.get(row.id);
    if (until !== undefined) coolingUntil.set(row.id, until);
  }
  const spentUntil = new Map<string, number | null>();
  for (const row of ready) {
    if (spent(row)) spentUntil.set(row.id, creditRecoveryAt(row, snapshot, cooldowns, now));
  }
  // 「在冷却」是接不了的原因之一：没有账号能接，而有的账号在冷却。
  //
  // 一个账号在冷却、另一个还热着时，平台接得了 —— 那是那个账号的事，不是平台
  // 的事，报「冷却」会让人以为整个平台都停用了。
  const blockedByCooling = usable.length === 0 && ready.some(cooling);

  let state: PlatformState;
  if (accounts.length === 0) state = "no_account";
  else if (on.length === 0) state = "accounts_off";
  else if (serving.length === 0) {
    // 有开着的账号，但一个能推理的凭据都没有。有凭据但过期了是一件事（等人
    // 刷新或重新登录），压根没有是另一件（要人去面板上填）。
    state = expired.length ? "credential_expired" : "no_credential";
  } else if (ready.length === 0) {
    // 名下有账号，但它们的凭据一个都读不出来：那是网关自己的故障。
    state = "credential_unknown";
  } else if (allSpent) state = "out_of_credits";
  else if (blockedByCooling) state = "cooling";
  // 账号与凭据都好，但最近每次请求都被排进队列：绿的那个「就绪」是假的（见
  // 本文件开头）。它只改这一格 —— 不冷却账号、不改选号、不摘模型。
  else if (queuedEveryTime(platform.id, now)) state = "queued";
  else state = "ready";

  const catalog = platformCatalog(platform, accounts, declared);
  return {
    platform: platform.id,
    kind: platform.kind,
    state,
    usable,
    serving,
    cooling: coolingUntil,
    spent: spentUntil,
    accounts: accounts.length,
    rows: accounts,
    on: on.length,
    catalog,
    ids: catalog.map((m) => m.id),
    // 恢复时间只算「额度用尽」与「冷却」这两种：它们有时刻表。
    //
    // 凭据过期不是定时器能算的事（等的是刷新或重新登录，人做的），凭据读不
    // 出来更不是（那是网关自己的故障）—— 两种都给 null。
    untilMs:
      state === "out_of_credits" || state === "cooling"
        ? recoveryTime(ready, allSpent, cooldowns, snapshot, now)
        : null,
    reason: reasonOf(
      state,
      platform.id,
      accounts.length,
      on.length,
      usable.length,
      unreadable.length,
      ready.length,
    ),
  };
}
