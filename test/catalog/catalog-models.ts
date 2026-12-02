// test/catalog/catalog-models.ts — 平台报上来的模型清单怎么变成目录里的那一份。
//
//   node --experimental-strip-types test/catalog/catalog-models.ts
//
// 离线：只调纯函数，不碰网关。
//
// 两家厂商的翻译在同一个文件里（SenseNova 与书生·端砚），因为它们共用的
// 「平台没报就不公布」这条规矩在同一处写。

import "../shared/data-dir-setup.ts";
import { check, section, finish } from "../shared/harness.ts";
import { senseNovaCatalogModels, internAiCatalogModels } from "../../lib/catalog/catalog-models.ts";

section("SenseNova 的目录");

const SENSE_MODELS = [
  {
    id: "sensenova-6.8-flash-lite",
    name: "SenseNova 6.8 Flash Lite",
    contextLength: 1048576,
    maxOutputLength: 65536,
    inputModalities: ["text"],
    outputModalities: ["text"],
    features: ["tools", "json_mode", "reasoning"],
  },
  {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    contextLength: 131072,
    maxOutputLength: 32768,
    inputModalities: ["text"],
    outputModalities: ["text"],
    features: ["tools"],
  },
];

const senseCatalog = senseNovaCatalogModels(SENSE_MODELS);
check("模型 id 是上游的那个", senseCatalog[0]?.id === "sensenova-6.8-flash-lite", String(senseCatalog[0]?.id));
check("名字是平台给的", senseCatalog[0]?.displayName === "SenseNova 6.8 Flash Lite");
check("平台说能思考就是能思考", senseCatalog[0]?.reasoning === true);
check("平台没说能思考就是不能", senseCatalog[1]?.reasoning === false);
check("平台说能调工具就是能调工具", senseCatalog[0]?.toolCall === true);
check("上下文长度是平台报的", senseCatalog[0]?.contextWindow === 1048576, String(senseCatalog[0]?.contextWindow));
check("输出上限是平台报的", senseCatalog[0]?.maxOutputTokens === 65536, String(senseCatalog[0]?.maxOutputTokens));

const bareCatalog = senseNovaCatalogModels([
  {
    id: "no-info",
    name: "",
    contextLength: 0,
    maxOutputLength: 0,
    inputModalities: [],
    outputModalities: [],
    features: [],
  },
]);
check("平台没报上下文，目录里就没有那个数", bareCatalog[0]?.contextWindow === undefined);
check("平台没报输出上限，目录里就没有那个数", bareCatalog[0]?.maxOutputTokens === undefined);
check("没名字就用 id", bareCatalog[0]?.displayName === "no-info");

section("书生·端砚的目录");

const INTERN_CATALOG_INPUT = [
  { id: "intern-s2", name: "intern-s2", contextLength: 131072, reasoning: true, toolCall: true },
  { id: "qwen3.8-27b", name: "Qwen3.8 27B", contextLength: 65536, reasoning: false, toolCall: true },
];
const internCatalog = internAiCatalogModels(INTERN_CATALOG_INPUT);
check("模型 id 是上游的那个", internCatalog[0]?.id === "intern-s2");
check("上下文是平台报的", internCatalog[0]?.contextWindow === 131072);
check("平台没报输出上限，目录里就没有那个数", internCatalog[0]?.maxOutputTokens === undefined);
check("模型能调工具", internCatalog[0]?.toolCall === true);

finish();
