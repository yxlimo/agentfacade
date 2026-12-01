// lib/admin/models/catalog.ts — 各上游的模型目录。
import { catalogGroups } from "../upstreams.ts";
// 计费的形状在 lib/catalog/catalog-billing.ts 一处定：面板这一层只把它传给契约。
import type { ModelBilling } from "../../catalog/catalog-billing.ts";

/** 目录里的一个模型。 */
export interface CatalogModelView {
  id: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  // 「不知道」在 CatalogModel 里是缺键（见 lib/catalog/catalog-models.ts）。面板这一格
  // 走的契约（CatalogModelSchema）是 proto3 的 bool，没有 presence —— 表达不了
  // 「不知道」，所以那里只能报 false。
  reasoning: boolean;
  toolCall: boolean;
  effortOptions: string[];
  /**
   * 计费倍率，0 是免费。
   *
   * 没人在这个模型上报价时是 undefined（「不知道」，见 lib/catalog/catalog-models.ts 的
   * CatalogModel.credits）。以前这里写 `?? 0`，把「不知道」当成了免费。
   */
  credits?: number;
  /**
   * 上游在 /models 里报的计费。
   *
   * 与上面那个 credits 不是一回事：那是人写的倍率（覆盖值），这是上游报的。两
   * 个都道上去，面板自己决定显示哪个。没有这一格 = 上游没报计费（不是免费）；
   * 有而 unknown 为真 = 报了但报的不是价格。
   */
  billing?: ModelBilling;
}

/**
 * 各上游的模型目录。
 *
 * 不给上游就是全部。倍率只有 WorkBuddy 与 Qoder 有 —— 没人在模型上报价时这一
 * 格不存在，**不是 0**：0 是「免费」，两件事不能在面板上糊成一个。
 *
 * 目录取自 `catalogGroups()`：那是唯一看开关的地方（关着的上游不公布模型）。
 * 以前这里各读各的目录，WorkBuddy 与 TokenRhythm 忘了看开关 —— 上游关了
 * 面板上还列着它的模型。
 */
export function catalogModels(upstreamId = ""): CatalogModelView[] {
  const out: CatalogModelView[] = [];
  for (const group of catalogGroups()) {
    if (upstreamId && group.group !== upstreamId) continue;
    for (const m of group.models) {
      out.push({
        id: m.id,
        displayName: m.displayName,
        contextWindow: m.contextWindow ?? 0,
        maxOutputTokens: m.maxOutputTokens ?? 0,
        reasoning: m.reasoning === true,
        toolCall: m.toolCall === true,
        effortOptions: m.effortOptions ?? [],
        // 只有真的报了价才写：契约那一头的 credits 是 optional，缺键是「不
        // 知道」，0 是「免费」。这里要是写 `?? 0`，两个意思就糊成一个了。
        ...(m.credits === undefined ? {} : { credits: m.credits }),
        ...(m.billing === undefined ? {} : { billing: m.billing }),
      });
    }
  }
  return out;
}
