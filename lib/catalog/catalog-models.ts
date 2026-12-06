// lib/catalog/catalog-models.ts — the model list, one shape whatever the client wants.
//
// 这一层只有形状：一个模型在目录里长什么样。造它的地方不在这里 —— 平台那一行拼
// 出来的那一份在 lib/upstream/catalog-models.ts，各家代码表拼出来的那一份在各自
// 的 lib/<vendor>/models.ts（qoderCatalogModels 那类），把几份合起来发布的是
// lib/router 一侧。
//
// 所以这里是叶子：只声明形状，不引平台、不引注册表、不引路由。它被谁都读得到，
// 正是「目录的那一格」不该绑在某一家身上的缘故。

// 计费的形状只在那一处定义（见 lib/catalog-billing.ts）：这一层只带着它走，
// 不重新拆一遍币种与单位。
import type { ModelBilling } from "./catalog-billing.ts";

/** A model, the same whatever the shape the client wants it in. */
export interface CatalogModel {
  /** The model id as the upstream knows it. */
  id: string;
  /** The name the list shows. */
  displayName: string;
  /** Whether the model can think. Absent when nobody knows — not the same as false. */
  reasoning?: boolean;
  /** Whether the model can call tools. Absent when nobody knows — not the same as false. */
  toolCall?: boolean;
  /** Absent when the gateway advertises no context window for the model. */
  contextWindow?: number;
  /** Absent when the platform does not say how much the model may answer. */
  maxOutputTokens?: number;
  /**
   * The modalities the upstream reports (what it takes in, what it answers in).
   *
   * Only a side the upstream reported is here: an empty array would be read as
   * "this model takes no text", which is a claim we cannot make. A platform
   * that does not report modalities has none of this at all.
   */
  modalities?: { input?: string[]; output?: string[] };
  /**
   * The thinking levels the model accepts, if it has a choice.
   *
   * An empty list is not the same as a missing one: it says the model has no
   * choice at all, which is an answer, not a gap.
   */
  effortOptions?: string[];
  /** The model the gateway actually ran, when it is not the one that was asked for. */
  backend?: string;
  /** What the account is charged at: 0 is free. Absent when nobody says. */
  credits?: number;
  /**
   * What the upstream's own /models says this model costs.
   *
   * A different thing from `credits` above: that one is the multiplier a person
   * wrote down, this one is what the platform reported. Neither overrides the
   * other; the panel decides which to show. Absent when the upstream reported no
   * billing at all — `unknown: true` inside is the other answer, "it reported
   * something that is not a price" (see lib/catalog-billing.ts).
   */
  billing?: ModelBilling;
}

