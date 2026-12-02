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

section("写进去、读回来、清空");

const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
const { store } = await import("../../lib/store/index.ts");
const { listModelOverrides, upsertModelOverrides, forgetPlatformModelOverrides } = await import(
  "../../lib/catalog/model-overrides.ts"
);

/** 这个平台名下的行有几条。 */
function overridesOf(platformId: string): number {
  return Number(
    (store()
      .prepare("SELECT COUNT(*) AS n FROM platform_model_override WHERE platform_id = ?")
      .get(platformId) as any)?.n ?? 0,
  );
}

createOpenPlatform({ id: "override-demo", label: "Override Demo", baseUrl: "https://api.override.test/v1" });
createOpenPlatform({ id: "keep-demo", label: "Keep Demo", baseUrl: "https://api.keep.test/v1" });

const written = upsertModelOverrides("override-demo", [
  { id: "m-1", displayName: "自定义模型", contextWindow: 12345 },
]);
check("人工条目写得进去", written.ok === true, written.message);
check("库里有一行", overridesOf("override-demo") === 1, String(overridesOf("override-demo")));
check("读得回来", listModelOverrides("override-demo").length === 1, String(listModelOverrides("override-demo").length));

// 另一个平台也写一条：写进去只动自己的那一份。
const kept = upsertModelOverrides("keep-demo", [{ id: "m-2", displayName: "别人的" }]);
check("另一个平台的人工条目写得进去", kept.ok === true, kept.message);

// 清一个没有行的平台：不报错，也不该删掉别人的。
const forgotten = forgetPlatformModelOverrides("no-such-platform-at-all");
check("清一个没有行的平台不报错", forgotten === 0, String(forgotten));

finish();
