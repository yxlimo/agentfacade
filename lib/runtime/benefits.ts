// lib/runtime/benefits.ts — 每日权益：谁该签到、怎么去签、签完记在哪，都在这一份里。
//
// 三份曾经分散在 lib/system、lib/router 与 lib/admin：形状在 system，定时器与状态在
// router，挑账号与那个单例在 admin。它们是同一件事的三段，不是三层各管一段——跑腿
// 器本来就是「把各层装配起来做的事情」：它读平台行与种类登记表（哪一类上游发积分）、
// 挑出开着的账号，再让各自那家的 kind 去问上游。这种装配件的家是 lib/runtime/，
// 不是叶子（system）也不是面板（admin）。
//
// 签到是幂等的：问两次，平台会答「已经领过了」。所以这里不需要自己的状态文件，
// 跑一次记一次就行。
//
// 加一个平台不是在这里加分支：哪一类上游发积分是种类自己说的（注册表里的
// benefits），平台模块由组合根登记。

import { log } from "../core/log.ts";
import { configFlag, configNumber } from "../system/config.ts";
import { kindOf, type BenefitOutcome } from "../upstream/provider-kinds.ts";
import { listProviders, provider } from "../platform/providers.ts";
import { platformOfAny } from "../platform/platforms.ts";
// The kinds register themselves; importing the file is what makes them known.
import "../kinds/index.ts";

export type { BenefitOutcome };

/**
 * 参与签到的账号：provider 的 id。
 *
 * 签到是账号的事 —— 上游名下的每个账号都要签，转发时先调哪个是策略的事。
 */
export type BenefitUpstream = string;

/** 一类上游的签到跑法。 */
export type BenefitRunner = (providerId: string) => Promise<BenefitOutcome>;

/**
 * 每类上游的签到跑法。
 *
 * 真的那份在 kind 注册表里；这份是给离线自测用的 —— 假的跑法换掉真的，
 * 一个上游都不碰。
 */
export type BenefitRunners = Record<string, BenefitRunner>;

/**
 * 注册表里那一类上游的签到跑法。
 *
 * 没有登记签到的种类就是没有：它不发积分，问它也是白问。
 */
function registeredRunner(kind: string): BenefitRunner | null {
  const entry = kindOf(kind);
  if (!entry?.benefits) return null;
  return (providerId) => {
    const row = provider(providerId);
    if (!row) throw new Error(`没有这个 Provider：${providerId}`);
    return entry.benefits!(row);
  };
}

/**
 * Run the benefits of every account given.
 *
 * 一个账号一次：名下的账号都要签到，不因策略而漏签 —— 策略管的是转发时先调
 * 谁，跟签到没关系。
 *
 * 给了 runners 就是用那份（离线自测：假的跑法，不碰任何上游）；没给就用注册
 * 表里登记的那个种类。
 */
export async function runBenefits(
  upstreams: BenefitUpstream[],
  runners?: BenefitRunners,
): Promise<BenefitOutcome[]> {
  const out: BenefitOutcome[] = [];
  for (const id of upstreams) {
    const row = provider(id);
    if (!row) continue;
    const runner = runners ? runners[row.kind] : registeredRunner(row.kind);
    if (!runner) continue;
    // 一个账号出错不挡着别的账号：签到是每个账号各自的事，一个账号的会话
    // 坏了，别的账号今天也该签上。
    try {
      out.push(await runner(id));
    } catch (e) {
      out.push({
        upstream: id,
        ok: false,
        credits: 0,
        report: [`签到出错：${(e as Error)?.message ?? String(e)}`],
        at: new Date().toISOString(),
      });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * The runner: the timer's face onto the sweep
 * ------------------------------------------------------------------ */

export interface BenefitsOptions {
  /** How often the check-in runs. */
  intervalMs: number;
  /**
   * The accounts that hand out credits.
   *
   * A function, not a list: the panel can add an account or switch one on
   * after the runner was made, and the next run has to know about it.
   */
  upstreams: () => BenefitUpstream[];
  /**
   * How to sign in.
   *
   * The default is the real thing. The split exists so the timer can be
   * checked offline: the real one talks to the upstream.
   */
  run?: (upstreams: BenefitUpstream[]) => Promise<BenefitOutcome[]>;
}

export interface BenefitsState {
  /** When the last run finished. */
  lastRunAt: string | null;
  /** What that run did. */
  lastOutcome: BenefitOutcome[] | null;
  /** A run is in progress. */
  running: boolean;
}

export class BenefitsRunner {
  private state: BenefitsState = { lastRunAt: null, lastOutcome: null, running: false };
  private readonly options: BenefitsOptions;

  // The options are a plain field, not a parameter property: the code runs
  // through Node's type stripping, which does not rewrite those.
  constructor(options: BenefitsOptions) {
    this.options = options;
  }

  /** The state of the last run, for the health endpoint. */
  get lastRun(): BenefitsState {
    return this.state;
  }

  /**
   * Take the daily benefits, if there is a session to take them with.
   */
  async runOnce(): Promise<void> {
    if (this.state.running) return;
    const upstreams = this.options.upstreams();
    if (!upstreams.length) return;
    this.state.running = true;
    try {
      const run = this.options.run;
      const outcomes = run ? await run(upstreams) : await runBenefits(upstreams);
      this.state.lastRunAt = new Date().toISOString();
      this.state.lastOutcome = outcomes;
      for (const outcome of outcomes) {
        const what = outcome.credits ? `+${outcome.credits} credits` : "nothing new";
        log.info(`  [BENEFITS] ${outcome.upstream}: ${what} — ${outcome.report.join("; ")}`);
      }
    } catch (e) {
      log.warn(`  [BENEFITS] failed: ${(e as Error).message}`);
    } finally {
      this.state.running = false;
    }
  }

  /**
   * Take the benefits now.
   *
   * There is no timer of its own: the periodic runner (lib/runtime/periodic.ts) calls
   * this, so a login state has one timer over it, not two.
   */
}

/* ------------------------------------------------------------------ *
 * The one runner of the process, and the accounts it takes
 * ------------------------------------------------------------------ */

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
