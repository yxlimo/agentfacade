// lib/admin/models/blockers.ts — 判定：目标与平台现在接不接得上。
//
// 面板与路由看的必须是同一个答案，所以判定住在一处：两边都从这里取，
// 不各算一套。
import { isPlatform } from "../../platform/platforms.ts";
import type { AggregateModel, AggregateTarget } from "../../catalog/aggregate.ts";
import { upstreamStateOf, type UpstreamId } from "../upstreams.ts";
import { platformCooling } from "../upstream-state.ts";
import type { PlatformAvailability } from "../../platform/platform-state.ts";
import type { HealthSnapshot } from "../../upstream/provider-kinds.ts";
import { TargetBlocker, UnpublishedReason, UpstreamState } from "../../gen/agentfacade/admin/v1/admin_pb.ts";

/** 平台那一层现在接不接得上。 */
export interface PlatformLayer {
  /** 现在接得上吗（有一个账号开着、有能推理的凭据、没在冷却、还有额度）。 */
  usable: boolean;
  /** 最早什么时候能再接（unix 毫秒）。0 = 现在就能接，或者算不出来。 */
  recoversAtMs: number;
  /** 接不了的理由：只给事实，文案在面板。 */
  blocker: TargetBlocker;
  /** 机器词，只有冷却/额度这类才有。空串 = 没有。 */
  blockerReason: string;
}

/**
 * 一个公布出来的模型没被公布的理由。
 *
 * 判据跟根路由那边一致（根路由拿 aggregateCatalog() 算的那份就是公布的
 * 清单），但这里多问一句：这个目标的上游登录了没有 —— 根路由的清单里不看
 * 凭据，模型在清单里但没人能接，面板要说得出来。
 *
 * 顺序：
 *
 *   1. 模型自己被停用了        → DISABLED
 *   2. 一个目标都没有          → NO_TARGET
 *   3. 目标全被停用了          → TARGET_DISABLED
 *   4. 目标的上游关着          → UPSTREAM_DISABLED
 *   5. 目标的上游没登录        → NO_CREDENTIAL
 *
 * 上游目录里有没有这个模型，**不在这里判**。目录不是「这个上游能服务什么」的
 * 完整清单（见 savePublishedModel 的注释），拿它判会把能用的模型标成「已下架」。
 * 目标里填过的名字会并进那个平台的目录（lib/router/catalog-routes.ts 的
 * modelsOfPlatform），所以填了就算数。
 *
 * 有一个目标能用，就是公布了（UNSPECIFIED）。多个目标有的能用有的不能时，
 * 能用的那些说了算 —— 理由留空。
 */
export function unpublishedReason(
  model: AggregateModel,
  availabilityOf: (group: UpstreamId) => PlatformAvailability | null,
): UnpublishedReason {
  if (!model.enabled) return UnpublishedReason.DISABLED;
  if (!model.targets.length) return UnpublishedReason.NO_TARGET;
  const enabled = model.targets.filter((target) => target.enabled);
  if (!enabled.length) return UnpublishedReason.TARGET_DISABLED;
  let firstBlocker: UnpublishedReason = UnpublishedReason.UNSPECIFIED;
  for (const target of enabled) {
    const blocker = targetBlocker(target, availabilityOf);
    if (!blocker) return UnpublishedReason.UNSPECIFIED; // 有能用的目标 → 公布了
    if (firstBlocker === UnpublishedReason.UNSPECIFIED) firstBlocker = blocker;
  }
  return firstBlocker;
}

/**
 * 一个目标为什么不能用。空 = 能用。
 *
 * 判据是平台现在接不接得上 —— 判定住在 platform-state.ts，面板与路由看的
 * 是同一个答案：
 *
 *   平台没有账号 / 账号都关着 → UPSTREAM_DISABLED（开关的事）
 *   开着但没有能推理的凭据    → NO_CREDENTIAL（去面板上填 key 或者登录）
 *
 * 两件事要人做的东西不一样，说得也不一样。
 */
export function targetBlocker(
  target: AggregateTarget,
  availabilityOf: (group: UpstreamId) => PlatformAvailability | null,
): UnpublishedReason {
  const group = target.group as UpstreamId;
  // 不认识的分组：不是一个平台，没有开关也没有目录 —— 当作关着。
  if (!isPlatform(group)) return UnpublishedReason.UPSTREAM_DISABLED;
  const availability = availabilityOf(group);
  if (!availability) return UnpublishedReason.UPSTREAM_DISABLED;
  if (availability.state === "no_account" || availability.state === "accounts_off") {
    return UnpublishedReason.UPSTREAM_DISABLED;
  }
  if (availability.state === "no_credential") return UnpublishedReason.NO_CREDENTIAL;
  // 额度用尽与冷却不摘模型：那是「现在接不了这个请求」，不是「没有这个模型」。
  //
  // 凭据过期与凭据读不出来同样不摘：前者等定时器刷就好，后者是网关自己的故障
  // —— 都不是「这个模型没有了」。
  //
  // 目录里有没有这个模型，**不算** blocker。上游的 /v3/config 不是它实际能服务
  // 什么的完整清单（实测 workbuddy.cn 的 deepseek-v4.1-flash、kimi-k3.1-pro
  // 后端都正常出话，目录里一个字都没提），拿它当"模型已下架"的判据会把能用的
  // 模型标成下架。真的没有的话，第一次请求上游会回 11102，那才是准的。
  return UnpublishedReason.UNSPECIFIED;
}

/** 现有判定给的目标级理由 → 契约里的枚举。这条路上只会产出这两格。 */
export function mapUnpublishedBlocker(reason: UnpublishedReason): TargetBlocker | null {
  switch (reason) {
    case UnpublishedReason.UPSTREAM_DISABLED:
      return TargetBlocker.UPSTREAM_DISABLED;
    case UnpublishedReason.NO_CREDENTIAL:
      return TargetBlocker.NO_CREDENTIAL;
    default:
      return null;
  }
}

/** 平台接不了的理由 → 契约里的枚举。只给后端真能产出的值。 */
function platformBlockerOf(availability: PlatformAvailability): TargetBlocker {
  // 凭据读不出来是网关自己的事：说不清，别猜成别的。
  if (availability.state === "credential_unknown") return TargetBlocker.UNKNOWN;
  switch (upstreamStateOf(availability)) {
    case UpstreamState.LOGGING_IN:
      return TargetBlocker.LOGGING_IN;
    case UpstreamState.CREDENTIAL_REJECTED:
      return TargetBlocker.CREDENTIAL_REJECTED;
    case UpstreamState.CREDENTIAL_EXPIRED:
      return TargetBlocker.CREDENTIAL_EXPIRED;
    case UpstreamState.NO_CREDENTIAL:
      return TargetBlocker.NO_CREDENTIAL;
    case UpstreamState.OUT_OF_CREDITS:
      return TargetBlocker.OUT_OF_CREDITS;
    case UpstreamState.COOLING:
      return TargetBlocker.COOLING;
    case UpstreamState.QUEUED:
      return TargetBlocker.QUEUED;
    default:
      return TargetBlocker.UNKNOWN;
  }
}

/**
 * 平台那一层现在接不接得上，以及接得上的时候是什么时候。
 *
 * 能不能接、什么时候能接，都是判定（platform-state.ts）说了算：面板与路由
 * 必须是同一个答案。
 *
 * 只给事实：能不能接、为什么接不了、什么时候能再接。文案在面板。
 */
export function platformStateOf(availability: PlatformAvailability, snapshot: HealthSnapshot | null): PlatformLayer {
  const cooling = platformCooling({ rows: availability.rows, snapshot });
  const usable = availability.usable.length > 0;
  const blocker = usable ? TargetBlocker.UNSPECIFIED : platformBlockerOf(availability);
  return {
    usable,
    // 恢复时间用面板自己的那个（0 = 算不出来，不猜）；判定那边的 untilMs 是
    // 路由用的「最早能试的时刻」，算不出来时它给一个固定时长。
    recoversAtMs: cooling.recoversAtMs,
    blocker,
    // 机器词只在冷却/额度这两档有：那是平台给的说法。别的档没有机器词。
    blockerReason:
      blocker === TargetBlocker.OUT_OF_CREDITS || blocker === TargetBlocker.COOLING ? cooling.cooldownReason : "",
  };
}

/** 目标的标识：同一个模型下 group + 上游模型 才唯一。 */
export function targetKey(target: AggregateTarget): string {
  return `${target.group}\u0000${target.upstreamModel}`;
}

/**
 * 现在真的会被用到的那一个目标（工作模型）。
 *
 * 路由的选法：目标按权重从大到小试，第一个「能用」的接住 —— 能用是指目标
 * 开着、上游开着、上游目录里还有这个模型、平台下有账号没在冷却、账号还有
 * 额度。一个都没有的时候不指：随便指一个就是在骗人。
 */
export function currentTargetKey(
  model: AggregateModel,
  availabilityOf: (group: UpstreamId) => PlatformAvailability | null,
): string | null {
  const candidates = model.targets.filter(
    (target) => target.enabled && targetBlocker(target, availabilityOf) === UnpublishedReason.UNSPECIFIED,
  );
  // 平台接得上：有一个账号开着、有能推理的凭据、没在冷却、还有额度（判定说的）。
  const usable = candidates.filter((target) => {
    const availability = availabilityOf(target.group as UpstreamId);
    return Boolean(availability && availability.usable.length > 0);
  });
  if (!usable.length) return null;
  const sorted = [...usable].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
  return targetKey(sorted[0]);
}
