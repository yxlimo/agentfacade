// lib/admin/benefits.ts — 每日权益的跑腿器，/health 与面板共用。
//
// 签到是幂等的：问两次，平台会答「已经领过了」。所以这里不需要自己的状态
// 文件，跑一次记一次就行。

import { configFlag, configNumber } from "../system/config.ts";
import { BenefitsRunner } from "../router/benefits.ts";
import type { BenefitUpstream } from "../system/benefits.ts";
import { listProviders } from "../platform/providers.ts";
import { kindOf } from "../upstream/provider-kinds.ts";
import { platformOfAny } from "../platform/platforms.ts";
// The kinds register themselves; importing the file is what makes them known.
import "../kinds/index.ts";

/**
 * 多久跑一次签到。
 *
 * 中国区的日子是按北京时间翻的。间隔是一小时而不是一天：Buddy 那趟活动
 * 只有一到四个小时，已经到账的赠金放着不动就是白等几个小时。
 *
 * 这是个数字，就按数字读：当字符串读（默认值空）的话，面板上那个控件的值会是
 * 空的，而实际生效的是一小时 —— 面板与网关对同一个设置各说各话。
 */
export const BENEFITS_INTERVAL_MS = configNumber("BENEFITS_INTERVAL_MS", 60 * 60 * 1000);

/**
 * 这个平台有没有签到这回事。
 *
 * 判据是平台那一种类有没有登记签到（注册表里的 benefits）：没登记的种类不发
 * 积分，问它也是白问。第三方开放平台（openai / anthropic 那一类）就是这种，
 * 它们在签到页上不占位置。
 */
export function platformHasBenefits(platform: string): boolean {
  return Boolean(kindOf(platformOfAny(platform)?.kind ?? "")?.benefits);
}

/**
 * 参与签到的账号，而且得是开着的。
 *
 * 哪些平台给积分是种类自己说的（注册表里的 benefits）：没登记的种类不发积分，
 * 问它也是白问。
 */
export function benefitUpstreams(): BenefitUpstream[] {
  if (configFlag("BENEFITS_DISABLED", false)) return [];
  return listProviders()
    .filter((row) => row.enabled && platformHasBenefits(row.platform))
    .map((row) => row.id);
}

/** 跑腿器。整个进程只有一个，面板和 /health 看的是同一份。 */
export const benefits = new BenefitsRunner({
  intervalMs: BENEFITS_INTERVAL_MS,
  // 现问：面板上刚加的上游、刚开的开关，下一次跑就能算进去 —— 定时器是一直
  // 设着的（启动时还没有账号也设），不只是面板上那个「现在签到」按钮。
  upstreams: benefitUpstreams,
});
