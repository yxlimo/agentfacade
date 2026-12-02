// test/catalog/model-overrides.ts — 人工手填的价盖掉自动读到的价。
//
//   node --experimental-strip-types test/catalog/model-overrides.ts
//
// 离线：只读 lib/catalog/model-overrides.ts，不发请求、不花额度。
//
// 手填的那一份是运营在面板上填的：它优先于上游自动读到的价，而且合成之后
// 标成 overridden（面板上要能看出这一格是人写的）。

import { mergeModelOverrides, type ModelOverrideRow } from "../../lib/catalog/model-overrides.ts";
import { readModelBilling } from "../../lib/catalog/catalog-billing.ts";
import type { CatalogModel } from "../../lib/catalog/catalog-models.ts";
import { check, finish, section } from "../shared/harness.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "model-overrides-check-"));

// 一份自动读到的价：每百万 8 / 28，币种 CNY。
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

section("手填盖掉自动读到的值");

const auto = readModelBilling("manual-wins", perMillionReply);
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
check("合成后标成人工写的", merged[0].billing?.overridden === true, JSON.stringify(merged[0].billing));
check("币种换成人工写的 USD", merged[0].billing?.currency === "USD", String(merged[0].billing?.currency));
check("价换成人工写的", merged[0].billing?.inputPerMillion === 4, String(merged[0].billing?.inputPerMillion));

finish();
