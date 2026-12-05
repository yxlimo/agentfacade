// lib/catalog-models.ts — the model list, one shape whatever the client wants.
//
// The models of every upstream, rendered into the shape the list uses. It
// lives on its own so the provider registry (lib/kinds.ts) and the router can
// both use it without importing each other.

import { QODER_EFFORTS, qoderCredits, qoderLabel, type QoderModel } from "../qoder/models.ts";
import { workbuddyLabel, type WorkBuddyModel } from "../workbuddy/models.ts";
// 计费的形状只在那一处定义（见 lib/catalog-billing.ts）：这一层只带着它走，
// 不重新拆一遍币种与单位。
import type { ModelBilling } from "./catalog-billing.ts";
import type { MiniMaxModel } from "../minimax/models.ts";
import type { ZcodeModel } from "../zcode/models.ts";
import type { SenseNovaModel } from "../sensenova/models.ts";
import type { InternAiCatalogModel } from "../intern-ai/models.ts";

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

export function qoderCatalogModels(models: QoderModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: qoderLabel(m),
    reasoning: m.reasoning,
    toolCall: true,
    contextWindow: m.context,
    maxOutputTokens: m.maxOutput,
    // A tier accepts a thinking level; a pinned model either thinks or does not,
    // and the list says which.
    ...(m.kind === "tier" ? { effortOptions: [...QODER_EFFORTS] } : {}),
    ...(m.backend ? { backend: m.backend } : {}),
    credits: qoderCredits(m.multiplier),
  }));
}

export function workbuddyCatalogModels(models: WorkBuddyModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: workbuddyLabel(m),
    reasoning: m.reasoning,
    toolCall: m.tools,
    contextWindow: m.context,
    maxOutputTokens: m.maxOutput,
    ...(m.efforts.length ? { effortOptions: [...m.efforts] } : {}),
    // A null multiplier means the client config states none, which is not the
    // same as free: the list says nothing about the price.
    ...(m.credits === null ? {} : { credits: m.credits }),
  }));
}

export function minimaxCatalogModels(models: MiniMaxModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.display_name,
    reasoning: m.reasoning,
    toolCall: m.tool_call,
    contextWindow: m.context,
    maxOutputTokens: m.output,
    effortOptions: m.effortOptions,
  }));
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

/**
 * SenseNova 的模型目录。
 *
 * 能力是平台自己报的（supported_features 里有 tools、reasoning），上下文长度
 * 与输出上限也是（context_length、max_output_length）。平台没报的那一项这里
 * 就没有 —— 不拿别的数来填。
 */
export function senseNovaCatalogModels(models: SenseNovaModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.name || m.id,
    reasoning: m.features.includes("reasoning"),
    toolCall: m.features.includes("tools"),
    ...(m.contextLength > 0 ? { contextWindow: m.contextLength } : {}),
    ...(m.maxOutputLength > 0 ? { maxOutputTokens: m.maxOutputLength } : {}),
    ...(m.billing ? { billing: m.billing } : {}),
  }));
}

/**
 * 书生·端砚的模型目录。
 *
 * 上下文长度是平台报的；输出上限平台没报，所以这里也没有 —— 客户端问多少
 * 就发多少。
 */
export function internAiCatalogModels(models: InternAiCatalogModel[]): CatalogModel[] {
  return models.map((m) => ({
    id: m.id,
    displayName: m.name || m.id,
    reasoning: m.reasoning,
    toolCall: m.toolCall,
    ...(m.contextLength > 0 ? { contextWindow: m.contextLength } : {}),
    ...(m.billing ? { billing: m.billing } : {}),
  }));
}

/* ------------------------------------------------------------------ *
 * 平台的目录：行说有哪些，表说它们是什么
 * ------------------------------------------------------------------ */

// 平台的目录（读平台那一行拼出来的那一份）住在 lib/upstream/catalog-models.ts：
// 它读的是行，而 kinds 只该看到 upstream。再导出，既有的调用方不用改。
export { catalogModelsFromRow, minimalCatalogModel } from "../upstream/catalog-models.ts";

/* ------------------------------------------------------------------ *
 * The aggregate catalog
 * ------------------------------------------------------------------ */

/** One target of an aggregate model. */
