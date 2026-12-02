// test/router/catalog.ts — 目录条目的形状：知道的字段才发。
//
//   node --experimental-strip-types test/router/catalog.ts
//
// 离线：纯函数，一个上游都不问。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

import type { CatalogGroup } from "../../lib/router/catalog.ts";
import type { CatalogModel } from "../../lib/catalog/catalog-models.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
process.env.FACADE_DATA_DIR = tmp;

const { groupCatalog } = await import("../../lib/router/catalog.ts");

/**
 * 目录里的一条模型：两种方言的字段都在这一份里（知道才发，所以都是可选的）。
 */
interface ModelEntry {
  /** OpenAI 形状的 object（"model"）。 */
  object?: string;
  id?: string;
  /** OpenAI 形状的 created（秒）。 */
  created: number;
  /** Anthropic 形状的 created_at（RFC 3339 字符串）。 */
  created_at?: string;
  /** 能力（Anthropic 形状里不知道就是 null）。 */
  capabilities?: {
    tools?: { supported?: boolean };
    reasoning?: { supported?: boolean; effort?: string[] };
  } | null;
  /** 上下文窗口与输出上限。 */
  limit?: { context?: number; output?: number };
  /** 价格。 */
  cost?: {
    text?: {
      input?: { price?: number; cache?: { read?: number } };
      output?: { price?: number };
    };
  };
  /** 模态。 */
  modalities?: { input?: string[]; output?: string[] };
}

/* ------------------------------------------------------------------ *
 * 8) OpenAI 的附加字段：知道的才发
 * ------------------------------------------------------------------ */

section("8. OpenAI 的附加字段");

/** 一个假的目录：一组模型，按 id 索引。 */
function fakeGroup(models: CatalogModel[]): CatalogGroup[] {
  return [{ group: "acme", models }];
}

const priced = groupCatalog(
  "acme",
  fakeGroup([
    {
      id: "m-price",
      displayName: "M Price",
      reasoning: true,
      toolCall: true,
      contextWindow: 1000000,
      maxOutputTokens: 384000,
      effortOptions: ["low", "high", "max"],
      modalities: { input: ["text", "image/jpeg"], output: ["text"] },
      billing: {
        mode: "token",
        currency: "USD",
        inputPerMillion: 0.15,
        outputPerMillion: 0.6,
        cacheReadPerMillion: 0.003,
      },
    },
  ]),
  "openai",
);
const pricedEntry = ((priced.data ?? [])[0] ?? {}) as unknown as ModelEntry;

check("limit.context", pricedEntry.limit?.context === 1000000, JSON.stringify(pricedEntry.limit));
check("limit.output", pricedEntry.limit?.output === 384000, JSON.stringify(pricedEntry.limit));
check("capabilities.tools.supported", pricedEntry.capabilities?.tools?.supported === true, JSON.stringify(pricedEntry.capabilities));
check("capabilities.reasoning.supported", pricedEntry.capabilities?.reasoning?.supported === true, JSON.stringify(pricedEntry.capabilities));
check(
  "capabilities.reasoning.effort",
  JSON.stringify(pricedEntry.capabilities?.reasoning?.effort) === JSON.stringify(["low", "high", "max"]),
  JSON.stringify(pricedEntry.capabilities?.reasoning?.effort),
);
check(
  "modalities 照上游的说",
  JSON.stringify(pricedEntry.modalities) === JSON.stringify({ input: ["text", "image/jpeg"], output: ["text"] }),
  JSON.stringify(pricedEntry.modalities),
);
check("cost.text.input.price", pricedEntry.cost?.text?.input?.price === 0.15, JSON.stringify(pricedEntry.cost));
check("cost.text.output.price", pricedEntry.cost?.text?.output?.price === 0.6, JSON.stringify(pricedEntry.cost));
check("cost.text.input.cache.read", pricedEntry.cost?.text?.input?.cache?.read === 0.003, JSON.stringify(pricedEntry.cost));

const plain2 = groupCatalog("acme", fakeGroup([{ id: "m-plain", displayName: "M Plain" }]), "openai");
const plainEntry = ((plain2.data ?? [])[0] ?? {}) as unknown as ModelEntry;
check("没有价格就没有 cost 这个键", !("cost" in plainEntry), JSON.stringify(plainEntry));
check("没有模态就没有 modalities 这个键", !("modalities" in plainEntry), JSON.stringify(plainEntry));
check("不知道能力就没有 capabilities 这个键", !("capabilities" in plainEntry), JSON.stringify(plainEntry));
check("不知道窗口就没有 limit 这个键", !("limit" in plainEntry), JSON.stringify(plainEntry));

const halfKnown = groupCatalog(
  "acme",
  fakeGroup([{ id: "m-half", displayName: "M Half", maxOutputTokens: 128 }]),
  "openai",
);
const halfEntry = ((halfKnown.data ?? [])[0] ?? {}) as unknown as ModelEntry;
check("只有输出上限时 limit 里没有 context", !("context" in (halfEntry.limit ?? {})), JSON.stringify(halfEntry.limit));
check("只有输出上限时 limit.output 在", halfEntry.limit?.output === 128, JSON.stringify(halfEntry.limit));

// 倍率计费：只存了 factor，丢了时段 —— 半个倍率是说谎，所以不发 cost。
const multiplier = groupCatalog(
  "acme",
  fakeGroup([
    {
      id: "m-mult",
      displayName: "M Mult",
      billing: { mode: "multiplier", credits: 0.15, multipliers: [{ factor: 0.5 }] },
    },
  ]),
  "openai",
);
const multEntry = ((multiplier.data ?? [])[0] ?? {}) as unknown as ModelEntry;
check("倍率计费不发 cost", !("cost" in multEntry), JSON.stringify(multEntry));

finish();
