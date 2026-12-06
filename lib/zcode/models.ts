// lib/zcode/models.ts — ZCode 的模型目录。
//
// ZCode 不用联网拉目录：它的模型表是内置的静态 JSON
// （config/provider/zcode-builtin.json，仓库里 revision 44）。
//
// 每个模型的 context / output / 思考档位都取自那份 JSON 的 `modelConfigRules`
// （按 `modelMatch` 正则逐条合并，后面的覆盖前面的）：
//
//   .*glm-5.*          → context 200000、output 64000（兜底）
//   .*glm-5\.3.*       → context 1000000、output 128000、档位 low/high/max
//   .*glm-5\.3-flash.* → 只改了输入格式（支持图片/视频/PDF）
//
// GLM-5.4 在那份 JSON 里没有专门规则，落到 `.*glm-5.*` 的兜底：context 200000、
// output 64000。这里不照抄兜底值，填的是 2026-12-04 23:00 额度生效后真上游的实测值：
//   output 131072 —— 发 max_tokens 384000 时上游回 400 code 1210
//     `max_tokens参数非法：限制数值范围[1,131072]`，上界写在错误里；131072 与 128000
//     都回 200，所以取 131072。
//   context 1000000 —— 约 92 万 token 的输入（cache_read 851968 + input 64640）回 200，
//     约 114 万 token 的输入回 stop_reason `model_context_window_exceeded`；真实分界在
//     这两者之间，取整百万。
//   efforts 保持空 —— 只发 thinking 回 200，多发 output_config.effort 回 400 code 3001
//     请求参数错误，5.4 跟 glm-5 一样只有开/关，没有 low/high/max 这条轴。
//
// 客户端那份 static 目录里还挂着 GLM-5.2 与 GLM-5-Turbo，但平台按账号限定的
// capabilities 里没有它们（那时候只有 `model:glm-5.3` 与 `model:glm-5.3-flash`），
// 发了也是 400 code 3006 `model not allowed`。实测确认后从目录里删了，
// 免得 agent 选到用不了的模型。
//
// 权益会跟着套餐变：2026-12-04 实测，这个账号的权益里只剩 `model:glm-5.4`，5.3 与
// 5.3-Flash 已经不在（所以才把 5.4 补进目录）。目录留全，公布哪些由下一段
// 说的 capabilities 过滤决定 —— 权益一变，目录自动跟着变，不用改代码。
//
// **平台还会按账号限定能用哪些模型**：额度接口的每个桶带 capabilities
// （`model:glm-5.3-flash` 这样）。不在这份清单里的模型，上游回 400 code 3006
// `model not allowed`，所以公布目录时就用这份清单过滤（见
// `setZcodeCapabilities` / `zcodeModelsInUse`）。
//
// 依据：docs/zcode/FINDINGS.md §8、§9。

import type { CatalogModel } from "../catalog/catalog-models.ts";

export interface ZcodeModel {
  id: string;
  displayName: string;
  context: number;
  output: number;
  reasoning: boolean;
  toolCall: boolean;
  /** 这个模型认哪些思考档位。 */
  efforts: string[];
}

/** 目录里的模型。Start Plan 给的就是这几个（平台 capabilities 也只报这几个）。 */
export const ZCODE_MODELS: ZcodeModel[] = [
  {
    id: "GLM-5.3",
    displayName: "GLM-5.3",
    context: 1_000_000,
    output: 128_000,
    reasoning: true,
    toolCall: true,
    efforts: ["low", "high", "max"],
  },
  {
    id: "GLM-5.3-Flash",
    displayName: "GLM-5.3-Flash",
    context: 1_000_000,
    output: 128_000,
    reasoning: true,
    toolCall: true,
    efforts: ["low", "high", "max"],
  },
  {
    // 空 efforts 是有意的：客户端对 glm-5 系列只写 thinking，没有 low/high/max
    // 这条轴。zcodeBody 看到空清单就不发 output_config（多发上游回 code 3001）。
    id: "GLM-5.4",
    displayName: "GLM-5.4",
    context: 1_000_000,
    output: 131_072,
    reasoning: true,
    toolCall: true,
    efforts: [],
  },
];

/** 目录里有的模型 id。 */
export function zcodeModelIds(): Set<string> {
  return new Set(ZCODE_MODELS.map((m) => m.id));
}

/** 按 id 找一个模型。大小写不敏感 —— agent 写的和客户端写的可能不一样。 */
export function matchZcodeModel(id: string): ZcodeModel | null {
  const exact = ZCODE_MODELS.find((m) => m.id === id);
  if (exact) return exact;
  const lower = id.toLowerCase();
  return ZCODE_MODELS.find((m) => m.id.toLowerCase() === lower) ?? null;
}

/** 这个模型能输出多少。查不到就说不知道，不拿别的数来填。 */
export function zcodeMaxOutput(id: string): number {
  return matchZcodeModel(id)?.output ?? 0;
}

/**
 * 平台说这个账号能用哪些模型（小写，`model:` 前缀去掉）。
 *
 * 额度接口的 capabilities 就是这个清单。没拉到额度之前是 null —— 那时候
 * 不做事先的过滤，公布整个目录（宁可让上游回 3006，也别把能用的模型藏了）。
 */
let entitled: Set<string> | null = null;

/** 记住平台说的权益。空清单等于「不知道」，不拿来过滤。 */
export function setZcodeCapabilities(caps: string[]): void {
  const names = caps
    .map((c) => String(c ?? "").trim())
    .filter((c) => c.toLowerCase().startsWith("model:"))
    .map((c) => c.slice("model:".length).trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) return;
  entitled = new Set(names);
}

/** 权益清单（测试用）。 */
export function zcodeCapabilities(): Set<string> | null {
  return entitled;
}

/** 这个账号能用（或者还不知道）的模型。 */
export function zcodeModelsInUse(): ZcodeModel[] {
  const caps = entitled;
  if (!caps) return ZCODE_MODELS;
  const usable = ZCODE_MODELS.filter((m) => caps.has(m.id.toLowerCase()));
  // 一个都对不上时不要公布空目录：那等于说网关连模型都没有。
  return usable.length ? usable : ZCODE_MODELS;
}

/**
 * 把 agent 要的思考档位换成这个模型认的那个。
 *
 * 各模型的档位不一样（glm-5.3 是 low/high/max，glm-5.2 是 high/max）。
 * 要的值不在清单里时取最近的，往**深**的那边靠（思考多点比少点安全）。
 */
export function zcodeEffortFor(id: string, wanted: string): string {
  const entry = matchZcodeModel(id);
  const allowed = entry?.efforts ?? [];
  const want = String(wanted ?? "").trim().toLowerCase();
  if (!allowed.length) return want;
  if (allowed.includes(want)) return want;

  // 档位从浅到深排一个梯子，用来量距离。
  const ladder = ["disabled", "minimal", "low", "medium", "high", "max"];
  const at = (value: string) => {
    const i = ladder.indexOf(value);
    return i < 0 ? ladder.indexOf("medium") : i;
  };
  const target = at(want);
  let best = allowed[0];
  let bestScore = Number.POSITIVE_INFINITY;
  for (const option of allowed) {
    const distance = at(option) - target;
    // 先比距离，同距离时取更深的那档。
    const score = Math.abs(distance) * 10 - (distance >= 0 ? 1 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = option;
    }
  }
  return best;
}

/** ZCode 的模型目录（内置的静态表）。 */
export function zcodeCatalogModels(models: ZcodeModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.displayName,
    reasoning: m.reasoning,
    toolCall: m.toolCall,
    contextWindow: m.context,
    maxOutputTokens: m.output,
    ...(m.efforts.length ? { effortOptions: [...m.efforts] } : {}),
  }));
}
