// test/catalog/catalog-billing.ts — prices read from an upstream /models reply.
//
//   node --experimental-strip-types test/catalog/catalog-billing.ts
//
// The fixtures below are the shapes real replies take, cut down to the fields the
// reader touches. Each one is fed in with an arbitrary platform name: the reading
// has to come from the model object, not from a table keyed by the caller's name.
//
// Four shapes are pinned: per-million strings with a declared currency, a bare
// pricing object with no unit, a typed array of per-token entries, and a nested
// cost tree with time-of-day multipliers. The two that declare no unit must report
// `unit: "unknown"` and leave their numbers unchanged — inferring a unit from how
// big the number looks would be an invented fact.

import {
  billingFor,
  billingOverrideProblem,
  readModelBilling,
  type ModelBilling,
} from "../../lib/catalog/catalog-billing.ts";
import { mergeModelOverrides, type ModelOverrideRow } from "../../lib/catalog/model-overrides.ts";
import type { CatalogModel } from "../../lib/catalog/catalog-models.ts";
import { check, finish, section } from "../shared/harness.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-billing-check-"));

// Per-million prices as strings, with both the list price and the price in force
const perMillionReply = {
  id: "glm-5.1",
  object: "model",
  currency: "CNY",
  input_price_per_million: "8.00000000",
  pricing: {
    currency: "CNY",
    unit: "per_1m_tokens",
    prompt: "8.00000000",
    completion: "28.00000000",
    cache_read: "2.00000000",
  },
  effective_pricing: {
    currency: "CNY",
    unit: "per_1m_tokens",
    prompt: "8.00000000",
    completion: "28.00000000",
    cache_read: "2.00000000",
  },
};

// A bare pricing object: every role is "0", no currency and no unit anywhere
const bareZeroReply = {
  id: "deepseek-v4-flash",
  context_length: 1048576,
  max_output_length: 65536,
  pricing: { prompt: "0", completion: "0", image: "0", request: "0", input_cache_read: "0" },
};

// The same bare container, but with real numbers and still no unit or currency
const bareUnstatedReply = {
  id: "bare-unnamed-unit",
  pricing: { prompt: "8", completion: "28", cache_read: "2" },
};

// Per-token USD prices in a typed array, one entry per role
const typedArrayReply = {
  id: "Agents-A1",
  input_modalities: [
    {
      type: "text",
      pricing: [
        { type: "prompt", unit: "token", cost_usd: "0.000016" },
        { type: "cached_prompt", unit: "token", cost_usd: "0.0000032" },
      ],
    },
  ],
  output_modalities: [{ type: "text", pricing: [{ type: "completion", unit: "token", cost_usd: "0.000064" }] }],
};

// A nested cost tree with no currency and no unit, plus a time-of-day multiplier
const nestedCostReply = {
  id: "deepseek-v4.1-flash",
  limit: { context: 1000000, output: 384000 },
  cost: {
    text: {
      input: { price: 0.15, cache: { read: 0.003 } },
      output: { price: 0.6 },
    },
    multipliers: [
      {
        when: { utc_days: { in: ["mon", "tue"] }, any: [{ all: [{ utc_hours: { gte: "01:00" } }] }] },
        factor: 2,
      },
    ],
  },
};

section("每百万字符串 + 声明的币种与单位");
const perMillion = readModelBilling("any-name", perMillionReply);
check("模式 token", perMillion.mode === "token", perMillion.mode);
check("单位按答复 declared 的 per_million", perMillion.unit === "per_million", String(perMillion.unit));
check("币种 CNY", perMillion.currency === "CNY", String(perMillion.currency));
check("输入 8", perMillion.inputPerMillion === 8, String(perMillion.inputPerMillion));
check("输出 28", perMillion.outputPerMillion === 28, String(perMillion.outputPerMillion));
check("缓存读 2", perMillion.cacheReadPerMillion === 2, String(perMillion.cacheReadPerMillion));
check("不是 unknown", perMillion.unknown === undefined, String(perMillion.unknown));

const discounted = readModelBilling("another-name", {
  ...perMillionReply,
  pricing: { currency: "CNY", unit: "per_1m_tokens", prompt: "8", completion: "28", cache_read: "2" },
  effective_pricing: { currency: "CNY", unit: "per_1m_tokens", prompt: "4", completion: "14", cache_read: "1" },
});
check("打折报生效价", discounted.inputPerMillion === 4, String(discounted.inputPerMillion));
check("打折的输出也是生效价", discounted.outputPerMillion === 14, String(discounted.outputPerMillion));
check("打折的缓存读也是生效价", discounted.cacheReadPerMillion === 1, String(discounted.cacheReadPerMillion));

section("裸 pricing：全 0 没币种没单位 → unknown；有数字没单位 → 原样报出");
const bareZero = readModelBilling("bare-zero", bareZeroReply);
check("模式 token", bareZero.mode === "token", bareZero.mode);
check("单位是 unknown", bareZero.unit === "unknown", String(bareZero.unit));
check("报的是 unknown", bareZero.unknown === true, String(bareZero.unknown));
check("输入价不给", bareZero.inputPerMillion === undefined, String(bareZero.inputPerMillion));
check("输出价不给", bareZero.outputPerMillion === undefined, String(bareZero.outputPerMillion));
check("缓存读价不给", bareZero.cacheReadPerMillion === undefined, String(bareZero.cacheReadPerMillion));
check("币种不猜", bareZero.currency === undefined, String(bareZero.currency));

const bareUnstated = readModelBilling("bare-unstated", bareUnstatedReply);
check("模式 token", bareUnstated.mode === "token", bareUnstated.mode);
check("单位仍是 unknown", bareUnstated.unit === "unknown", String(bareUnstated.unit));
check("数字原样报出", bareUnstated.inputPerMillion === 8, String(bareUnstated.inputPerMillion));
check("输出原样报出", bareUnstated.outputPerMillion === 28, String(bareUnstated.outputPerMillion));
check("缓存读原样报出", bareUnstated.cacheReadPerMillion === 2, String(bareUnstated.cacheReadPerMillion));
check("币种仍不猜", bareUnstated.currency === undefined, String(bareUnstated.currency));
check("有数字就不是 unknown", bareUnstated.unknown === undefined, String(bareUnstated.unknown));

section("按 type 分项的数组：每 token 的美元价");
const typedArray = readModelBilling("typed-array", typedArrayReply);
check("模式 token", typedArray.mode === "token", typedArray.mode);
check("单位按条目的声明换算", typedArray.unit === "per_token", String(typedArray.unit));
check("币种由 cost_usd 字段声明", typedArray.currency === "USD", String(typedArray.currency));
check("0.000016 → 16", typedArray.inputPerMillion === 16, String(typedArray.inputPerMillion));
check("0.000064 → 64", typedArray.outputPerMillion === 64, String(typedArray.outputPerMillion));
check("cached_prompt 落到缓存读", typedArray.cacheReadPerMillion === 3.2, String(typedArray.cacheReadPerMillion));
check("不是 unknown", typedArray.unknown === undefined, String(typedArray.unknown));

section("嵌套 cost + 时段倍率：没单位没币种");
const nestedCost = readModelBilling("nested-cost", nestedCostReply);
check("模式 token", nestedCost.mode === "token", nestedCost.mode);
check("单位是 unknown", nestedCost.unit === "unknown", String(nestedCost.unit));
check("币种没声明就不填", nestedCost.currency === undefined, String(nestedCost.currency));
check("输入 0.15", nestedCost.inputPerMillion === 0.15, String(nestedCost.inputPerMillion));
check("输出 0.6", nestedCost.outputPerMillion === 0.6, String(nestedCost.outputPerMillion));
check("缓存读 0.003", nestedCost.cacheReadPerMillion === 0.003, String(nestedCost.cacheReadPerMillion));
check("倍率照抄", nestedCost.multipliers?.[0]?.factor === 2, JSON.stringify(nestedCost.multipliers));
check("不是 unknown", nestedCost.unknown === undefined, String(nestedCost.unknown));

section("倍率计费：没有单价也说得清");
const multiplierOnly = readModelBilling("multiplier", { credits: 0.15, multipliers: [{ factor: 3 }] });
check("只有倍率也是 multiplier 模式", multiplierOnly.mode === "multiplier", multiplierOnly.mode);
check("倍率读成 credits", multiplierOnly.credits === 0.15, String(multiplierOnly.credits));
check("倍率照样读出来", multiplierOnly.multipliers?.[0]?.factor === 3, JSON.stringify(multiplierOnly.multipliers));
const factorOnly = readModelBilling("factor-only", { cost: { multipliers: [{ factor: 2 }] } });
check("只有时段倍率也是 multiplier 模式", factorOnly.mode === "multiplier", factorOnly.mode);
check("credits 不编", factorOnly.credits === undefined, String(factorOnly.credits));

section("没有计费字段的模型");
const unpriced = readModelBilling("unpriced", {
  id: "glm-4.5",
  object: "model",
  context_length: 131072,
  max_tokens: 98304,
});
check("模式 none", unpriced.mode === "none", unpriced.mode);
check("没有价格字段", unpriced.inputPerMillion === undefined && unpriced.outputPerMillion === undefined);
check("没有单位也没报 unknown", unpriced.unit === undefined && unpriced.unknown === undefined);
check("limit 里的 token 数不是价格", readModelBilling("limits", { limit: { output: 384000 } }).mode === "none");
check("空对象不炸", readModelBilling("empty", {}).mode === "none");

section("平台行的名字不参与计价");
const byRow = billingFor({ id: "my-relay", kind: "openai" }, perMillionReply);
check(
  "同一个答复，行叫什么名字都一样",
  byRow.mode === "token" && byRow.inputPerMillion === 8 && byRow.currency === "CNY" && byRow.unit === "per_million",
  JSON.stringify(byRow),
);
check(
  "没有平台的调用方也读到同一份",
  readModelBilling("no-such-platform", perMillionReply).inputPerMillion === 8,
  JSON.stringify(readModelBilling("no-such-platform", perMillionReply)),
);

section("坏值当没给");
const badValues = readModelBilling("bad", {
  pricing: {
    currency: "CNY",
    unit: "per_1m_tokens",
    prompt: "abc",
    completion: null,
    cache_read: "2.00000000",
  },
});
check("坏字符串当没给", badValues.inputPerMillion === undefined, String(badValues.inputPerMillion));
check("null 当没给", badValues.outputPerMillion === undefined, String(badValues.outputPerMillion));
check("好的那个照样读", badValues.cacheReadPerMillion === 2, String(badValues.cacheReadPerMillion));
check(
  "空字符串不是 0",
  readModelBilling("empty-string", { pricing: { currency: "CNY", prompt: "" } }).mode === "none",
);
check(
  "数组条目缺 cost_usd 当没给",
  readModelBilling("missing-cost", {
    input_modalities: [{ type: "text", pricing: [{ type: "prompt", unit: "token" }] }],
  }).mode === "none",
);

section("反证：带币种带单位的 0 是免费，不是 unknown");
const free = readModelBilling("free", {
  pricing: { currency: "CNY", unit: "per_1m_tokens", prompt: "0", completion: "0", cache_read: "0" },
});
check("真的是 0 就报 0", free.inputPerMillion === 0, String(free.inputPerMillion));
check("真的是 0 就不给 unknown", free.unknown === undefined, String(free.unknown));
check("单位还是声明的那个", free.unit === "per_million", String(free.unit));

section("手填盖掉自动读到的值");
const auto: ModelBilling | undefined = readModelBilling("manual-wins", perMillionReply);
const base: CatalogModel = { id: perMillionReply.id, displayName: perMillionReply.id, billing: auto };
const manual: ModelOverrideRow = {
  id: perMillionReply.id,
  billingMode: "token",
  billingCurrency: "USD",
  billingInputPerMillion: 4,
  billingOutputPerMillion: 14,
  billingCacheReadPerMillion: 1,
};
const merged = mergeModelOverrides([base], [manual]);
check("基础那份带着自动读到的价", base.billing?.currency === "CNY" && base.billing?.inputPerMillion === 8);
check("合成后标成人工写的", merged[0].billing?.overridden === true, JSON.stringify(merged[0].billing));
check("币种换成人工写的 USD", merged[0].billing?.currency === "USD", String(merged[0].billing?.currency));
check("价换成人工写的", merged[0].billing?.inputPerMillion === 4, String(merged[0].billing?.inputPerMillion));
check(
  "校验仍拒绝没见过的币种",
  billingOverrideProblem({ mode: "token", currency: "EUR" }) !== null,
  String(billingOverrideProblem({ mode: "token", currency: "EUR" })),
);
check("校验放过人工那份", billingOverrideProblem({ mode: manual.billingMode, currency: manual.billingCurrency }) === null);

finish();
