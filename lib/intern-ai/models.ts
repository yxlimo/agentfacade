// lib/intern-ai/models.ts — Discovery 子站有哪些模型，id 是什么。
//
// 两个清单，说的不是一回事：
//
//   Discovery 推理   GET {discovery-api}/v1/models              这把 key 真正能调的
//   Discovery 控制台 GET {discovery}/api/tokenplan/v1/models    平台在售的模型
//
// 推理端点的回答是 OpenAI 的壳 `{object:"list", data:[…]}`，但是 Discovery 的
// 回答里还并列一个 `models` 数组：那是决策模型（SystemOne 接口专用），放在
// `models[].name` 里，不在 `data[].id` 里。
//
// 选模型的时候看三件事：id 是什么、支持哪些协议、落在哪一批墨点里（见
// lib/intern-ai/quota.ts）。

import { INTERN_AI_DISCOVERY_API_BASE, INTERN_AI_DISCOVERY_BASE } from "./config.ts";
import { consoleApi } from "./platform.ts";
import type { InternAiSession } from "./auth.ts";
// 计费的形状与读法只在 lib/catalog/catalog-billing.ts（描述符表 + 读取器）：这个平台把
// 每 token 的美元价格塞在按模态分的数组里，拆法归那张表。
import { billingFor, type ModelBilling } from "../catalog/catalog-billing.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../dialect/json-value.ts";

/** 推理端点上的一个模型。 */
export interface InternAiModel {
  /** 调模型时用的 id。 */
  id: string;
  /** 人看的名字。 */
  name: string;
  /** 上下文长度，token 数。 */
  contextLength: number;
  /** 输入模态，比如 ["text"]。 */
  inputTypes: string[];
  /** 支持的能力。平台给的是中文，比如「工具调用」。 */
  capabilities: string[];
  /** 能力的英文说法。平台给中文的时候这一份是空的。 */
  capabilitiesEn: string[];
  /** 支持的协议，比如 ["OpenAI ChatCompletions"]。 */
  supportedProtocols: string[];
  /**
   * 上游在 /models 里报的计费。
   *
   * 没有这一格 = 上游没报计费；有而 unknown 为真 = 报了但报的不是价格。原始条目
   * 解析完就丢，不在这里带上就只能为了显示价格再问一次上游。
   */
  billing?: ModelBilling;
}

/** 决策模型（只支持 SystemOne 接口）。 */
export interface InternAiDecisionModel {
  /** 调模型时用的 id。 */
  name: string;
  description: string;
  releaseDate: string;
}

/** 推理端点的模型清单。 */
export interface InternAiModelList {
  models: InternAiModel[];
  /** 决策模型，和生成模型并列，不在 models 里。 */
  decisionModels: InternAiDecisionModel[];
}

/** 数字：平台给的可能是字符串，坏的当 0。 */
function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** 把推理端点的一行读成模型。 */
export function parseModelRow(row: unknown): InternAiModel {
  // 这个模块就是书生·端砚，所以只拿 kind 查描述符：平台行叫什么名字与价格无关。
  const billing = billingFor({ kind: "intern-ai" }, row);
  const record = jsonObjectOf(row);
  const inputTypes = record?.input_types;
  const capabilities = record?.capabilities;
  const capabilitiesEn = record?.capabilities_en;
  const protocols = record?.supported_protocols;
  return {
    id: String(record?.id ?? ""),
    name: String(record?.name ?? record?.id ?? ""),
    contextLength: num(record?.context_length),
    inputTypes: Array.isArray(inputTypes) ? inputTypes.map(String) : [],
    capabilities: Array.isArray(capabilities) ? capabilities.map(String) : [],
    capabilitiesEn: Array.isArray(capabilitiesEn) ? capabilitiesEn.map(String) : [],
    supportedProtocols: Array.isArray(protocols) ? protocols.map(String) : [],
    // mode: none 是不取；unknown 是个结论，要留着。
    ...(billing.mode === "none" ? {} : { billing }),
  };
}

/** 读一次推理端点的模型清单。 */
export function parseModelList(body: unknown): InternAiModelList {
  const record = jsonObjectOf(body);
  const listed = Array.isArray(body) ? body : record?.data;
  const rows = Array.isArray(listed) ? listed : [];
  const decision = record?.models;
  return {
    models: rows.map(parseModelRow),
    decisionModels: Array.isArray(decision)
      ? decision.map((row) => {
          const item = jsonObjectOf(row);
          return {
            name: String(item?.name ?? ""),
            description: String(item?.description ?? ""),
            releaseDate: String(item?.release_date ?? ""),
          };
        })
      : [],
  };
}

/** 用一把 key 问 Discovery 推理端点要模型清单。 */
export async function listDiscoveryModels(apiKey: string): Promise<InternAiModelList> {
  const r = await fetch(`${INTERN_AI_DISCOVERY_API_BASE}/models`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const record = jsonObjectOf(body);
  if (!r.ok) {
    const error = jsonObjectOf(record?.error);
    const message = String(error?.message ?? record?.message ?? "").slice(0, 200);
    throw new Error(`问模型清单失败（HTTP ${r.status}）${message ? `：${message}` : ""}`);
  }
  return parseModelList(body);
}

/** Discovery 控制台上在售的模型。 */
export async function listDiscoveryConsoleModels(
  session: InternAiSession,
  token: string,
  page = 1,
  pageSize = 50,
): Promise<InternAiModel[]> {
  const data = await consoleApi<unknown>(INTERN_AI_DISCOVERY_BASE, "/api/tokenplan/v1/models", session, token, {
    query: { page, page_size: pageSize },
  });
  // 数组叫 models，不叫 items。
  const record = jsonObjectOf(data);
  const listed = Array.isArray(data) ? data : record?.models;
  const items = Array.isArray(listed) ? listed : [];
  return items.map((row) => {
    const item = jsonObjectOf(row);
    const inputTypes = item?.input_types;
    const capabilities = item?.capabilities;
    const capabilitiesEn = item?.capabilities_en;
    const protocols = item?.supported_protocols;
    return {
      id: String(item?.id ?? ""),
      name: String(item?.display_name ?? item?.display_name_en ?? item?.id ?? ""),
      contextLength: num(item?.context_length),
      inputTypes: Array.isArray(inputTypes) ? inputTypes.map(String) : [],
      capabilities: Array.isArray(capabilities) ? capabilities.map(String) : [],
      capabilitiesEn: Array.isArray(capabilitiesEn) ? capabilitiesEn.map(String) : [],
      supportedProtocols: Array.isArray(protocols) ? protocols.map(String) : [],
    };
  });
}

/* ------------------------------------------------------------------ *
 * 目录
 * ------------------------------------------------------------------ */

/** 目录里的一个模型：面板与客户端看的那些字段。 */
export interface InternAiCatalogModel {
  /** 调模型时用的 id。 */
  id: string;
  /** 人看的名字。 */
  name: string;
  /** 上下文长度，token 数。平台没报就是 0（= 不知道）。 */
  contextLength: number;
  /** 能不能思考。 */
  reasoning: boolean;
  /** 能不能调工具。 */
  toolCall: boolean;
  /** 上游在 /models 里报的计费。没有这一格 = 上游没报计费。 */
  billing?: ModelBilling;
}

/**
 * 平台说的能力里有没有这一样。
 *
 * 平台给的是中文（「工具调用」「深度思考」），也有一份英文的。两份都看，
 * 免得平台哪天只给中文或者只给英文。
 */
export function hasCapability(capabilities: string[], kind: "tool" | "reasoning"): boolean {
  const text = capabilities.join(" ").toLowerCase();
  if (kind === "tool") return /tool|function|工具/.test(text);
  return /reason|think|思考|推理/.test(text);
}

/**
 * 把推理端的清单与控制台在售的清单合成目录里的那一份。
 *
 * 推理端是准的 —— 这把 key 真正能调的就是这些 —— 但它只给 id 与名字。上下文
 * 长度与「能不能思考、能不能调工具」在控制台那份清单里（平台给的是中文的能
 * 力名）。所以两份合起来看：推理端说了算有哪个模型，控制台补上它的脾气。
 *
 * 控制台那份拿不到的时候，工具调用按「有」算：推理端是 OpenAI 方言的接口，
 * 回答里就带着 tool_calls —— 平台在售的模型都接 tools。
 */
export function mergeCatalogModels(
  inference: InternAiModel[],
  consoleModels: InternAiModel[] = [],
): InternAiCatalogModel[] {
  return inference.map((model) => {
    const listed = consoleModels.find((c) => c.id === model.id);
    const capabilities = listed ? [...listed.capabilities, ...listed.capabilitiesEn] : [];
    // 推理端只给 id，名字其实也是 id；有正经名字就用控制台那份的。
    const name = model.name && model.name !== model.id ? model.name : listed?.name;
    return {
      id: model.id,
      name: name || model.id,
      contextLength: Number(model.contextLength || listed?.contextLength || 0),
      reasoning: capabilities.length ? hasCapability(capabilities, "reasoning") : false,
      toolCall: capabilities.length ? hasCapability(capabilities, "tool") : true,
      // 计费只从推理端那一份取：价格是那个端点的答复里报的，控制台那份没有。
      ...(model.billing ? { billing: model.billing } : {}),
    };
  });
}

/**
 * 合成好的清单摆成目录的形状。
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
