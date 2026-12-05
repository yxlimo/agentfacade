// lib/upstream/catalog-models.ts — 平台那一行怎么变成目录里的模型清单。
//
// 这一格住在 upstream 而不是 catalog：读的是平台那一行（lib/platform/open-platforms.ts），
// 而读行的形状属于这一层 —— kinds 只该看到 upstream，不该为了一个纯函数引 catalog。
// lib/catalog/catalog-models.ts 仍然再导出它，既有的调用方不用改。
//
// 这里只读行、不写行。

import { openPlatformOf, type ModelTraits } from "../platform/open-platforms.ts";
import { commonTraitsOf } from "../catalog/common-model-traits.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";

/**
 * 只认得名字的模型。
 *
 * 元数据表里没有它 —— 名字是行里的，能力与窗口我们不知道。不知道就不写：填
 * 一个猜的数等于对客户端撒谎（客户端会拿它当承诺）。这两个布尔也不例外：
 * `toolCall: false` 会被读成「这个模型不能调工具」，而它可能能 —— 与
 * contextWindow 同一个口径，缺键才是「这一层没有关于它的知识」。见
 * CatalogModel 上那两个字段的注释。
 */
export function minimalCatalogModel(id: string): CatalogModel {
  return { id, displayName: id };
}

/**
 * 行里报的参数盖在不知道的那一份上。
 *
 * 行里有的字段用行里的（那是上游/人明确说的），没有的字段继续用传进来的那一份
 * （代码表或上游缓存的元数据）。`defaultEffort` 还没有消费者（CatalogModel 没有
 * 这一格），只存在行里。
 */
function withTraits(model: CatalogModel, traits: ModelTraits | undefined): CatalogModel {
  if (!traits) return model;
  const out: CatalogModel = { ...model };
  if (traits.contextWindow !== undefined) out.contextWindow = traits.contextWindow;
  if (traits.maxOutputTokens !== undefined) out.maxOutputTokens = traits.maxOutputTokens;
  if (traits.reasoning !== undefined) out.reasoning = traits.reasoning;
  if (traits.toolCall !== undefined) out.toolCall = traits.toolCall;
  if (traits.credits !== undefined) out.credits = traits.credits;
  if (traits.billing !== undefined) out.billing = traits.billing;
  // 空档位照收：上游明确说「不能选档」，丢掉它下一层（代码表）的档位就会回来 ——
  // 客户端又被告诉这个模型有档可选。
  if (traits.efforts !== undefined) out.effortOptions = [...traits.efforts];
  const modalities = mergeModalities(out.modalities, traits);
  if (modalities) out.modalities = modalities;
  return out;
}

/**
 * 把模态的两侧合起来。
 *
 * 只有上游报了的那一侧才有：没报的一侧不写（空数组会被读成「不支持这一种」）。
 * 已有的一侧不被后来的层盖掉 —— 与别的字段同一个口径：先说过的算数。
 */
function mergeModalities(
  current: CatalogModel["modalities"],
  traits: ModelTraits | undefined,
): CatalogModel["modalities"] | undefined {
  if (!traits) return current;
  const input = current?.input ?? traits.modalitiesInput;
  const output = current?.output ?? traits.modalitiesOutput;
  if (input === undefined && output === undefined) return current;
  return {
    ...(input !== undefined ? { input: [...input] } : {}),
    ...(output !== undefined ? { output: [...output] } : {}),
  };
}

/**
 * 只补还没有的字段：前几层说过的那几格一个字也不动。
 *
 * 判据是「这个键在不在」，不是「是不是真值」：`reasoning: false`、`toolCall:
 * false`、`efforts: []` 都是明确的结论，与缺键（谁也不说话）不是同一件事。
 */
function withUnknownTraits(model: CatalogModel, traits: ModelTraits | undefined): CatalogModel {
  if (!traits) return model;
  const out: CatalogModel = { ...model };
  if (out.contextWindow === undefined && traits.contextWindow !== undefined) {
    out.contextWindow = traits.contextWindow;
  }
  if (out.maxOutputTokens === undefined && traits.maxOutputTokens !== undefined) {
    out.maxOutputTokens = traits.maxOutputTokens;
  }
  if (out.reasoning === undefined && traits.reasoning !== undefined) out.reasoning = traits.reasoning;
  if (out.toolCall === undefined && traits.toolCall !== undefined) out.toolCall = traits.toolCall;
  if (out.credits === undefined && traits.credits !== undefined) out.credits = traits.credits;
  if (out.billing === undefined && traits.billing !== undefined) out.billing = traits.billing;
  if (out.effortOptions === undefined && traits.efforts !== undefined) {
    out.effortOptions = [...traits.efforts];
  }
  const modalities = mergeModalities(out.modalities, traits);
  if (modalities) out.modalities = modalities;
  return out;
}

/**
 * 平台的目录：平台那一行说了算。
 *
 * 行里的 id 与**顺序**就是公布的 id 与顺序（顺序决定面板与路由里的模型次序）。
 * 元数据按字段一层一层盖上，前一层说过的算数：
 *
 *   人工元数据（最外层 applyModelOverrides 已经做过，这一层看不见）
 *   → 行里的参数（`row.models.traits`，问上游时要回来的那一份）
 *   → 代码表 `known`
 *   → 共性表（仅当行里的 traitsFromCommon 开着且命中，只补仍然没有的字段）
 *   → 最小形状
 *
 * 按**字段**取，不是整条替换：上游报了窗口而没报档位时，档位仍然是代码表的唯一
 * 事实。共性表是人工整理的近似，排在最后：它只补前几层都没说的字段，不盖明确的
 * 结论（上游说 `reasoning: false` 就是不能思考，近似说 true 也是它错）。
 *
 * 它不造模型：命中与否都不影响 items 里有哪些模型（那是行的事）。
 *
 * 两种「空」不是一个意思，别混：
 *
 *   行读不到（null）：平台行没了，理论上不该发生。方言族的目录只有行里那一份，
 *     行没了就是空 —— 不拿代码里的目录去顶：那会让删掉的平台自己回来。
 *
 *   行在、目录是空的：这个平台没有模型。上游还没拉到，就是这个意思。
 */
export function catalogModelsFromRow(
  provider: { platform: string },
  codeCatalog: () => CatalogModel[],
  known?: (id: string) => CatalogModel | undefined,
): CatalogModel[] {
  const row = openPlatformOf(provider.platform);
  if (!row) return codeCatalog();
  return row.models.items.map((id) => {
    const merged = withTraits(known?.(id) ?? minimalCatalogModel(id), row.models.traits[id]);
    // 共性表排在最后，只补前几层都没说的字段。开关关着就完全不看它（同样的 id
    // 在开关前后必须一模一样）。
    if (!row.traitsFromCommon) return merged;
    return withUnknownTraits(merged, commonTraitsOf(id) ?? undefined);
  });
}
