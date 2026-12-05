// test/upstream/catalog-models.ts — 平台那一行怎么变成目录里的模型清单。
//
//   node --experimental-strip-types test/upstream/catalog-models.ts
//
// 离线：一个临时数据目录，不起服务，不发请求，不碰真凭据。
//
// 这个函数（catalogModelsFromRow）原来住在 lib/catalog/catalog-models.ts，可它只读
// 平台那一行、不写行 —— 读行的形状是 upstream 那一层的事，kinds 只该看到 upstream。
// 所以它搬进了 lib/upstream/catalog-models.ts，catalog 那一份改成再导出。
//
// 这一条钉的是搬家之后**新家**的规矩（旧路径的集成断言还在
// test/platform/open-platforms.ts，两边都要绿）：
//
//   1. 两处是同一个函数：再导出不是抄一份
//   2. 行读不到：用调用方给的代码目录，不拿别的东西顶
//   3. 行在、目录是空的：空数组 —— 不退回代码目录（那会让删掉的平台自己回来）
//   4. 行里有什么、按什么顺序：行说了算
//   5. 行里的参数盖在代码表上，代码表其它字段还在
//   6. 行里有、代码表没有的 id：只给名字，能力一格都不写（不猜）

import "../shared/data-dir-setup.ts";
import { check, section, finish } from "../shared/harness.ts";

const { createOpenPlatform, syncPlatformModels } = await import("../../lib/platform/open-platforms.ts");
const { catalogModelsFromRow, minimalCatalogModel } = await import("../../lib/upstream/catalog-models.ts");
const fromCatalog = await import("../../lib/catalog/catalog-models.ts");

section("两处是同一个函数");

check(
  "catalog 那一份是再导出，不是抄一份",
  fromCatalog.catalogModelsFromRow === catalogModelsFromRow &&
    fromCatalog.minimalCatalogModel === minimalCatalogModel,
  "import 到的不是同一个引用",
);

section("行读不到 / 行是空的");

const CODE = [{ id: "from-code", displayName: "From Code" }];

check(
  "行读不到就用调用方给的代码目录",
  catalogModelsFromRow({ platform: "no-such-platform" }, () => CODE)[0]?.id === "from-code",
  JSON.stringify(catalogModelsFromRow({ platform: "no-such-platform" }, () => CODE)),
);
check(
  "行读不到时把代码目录原样返回（不是重造一份）",
  catalogModelsFromRow({ platform: "no-such-platform" }, () => CODE) === CODE,
  "返回的不是同一个数组",
);

const made = createOpenPlatform({ id: "empty-demo", label: "空目录", baseUrl: "https://empty.test/v1" });
check("建一行空目录的平台", made.ok === true, made.message);
const empty = catalogModelsFromRow({ platform: "empty-demo" }, () => CODE);
check("行在、目录空：是空数组，不退回代码目录", empty.length === 0, JSON.stringify(empty));

section("行里的 id 与顺序说了算");

const row = createOpenPlatform({ id: "order-demo", label: "顺序", baseUrl: "https://order.test/v1" });
check("建一行来放目录", row.ok === true, row.message);

const KNOWN = {
  id: "demo-model-1",
  displayName: "Demo Model 1",
  effortOptions: ["low", "high"],
  maxOutputTokens: 4096,
};
const byId = (id: string) => (id === KNOWN.id ? KNOWN : undefined) as never;
// 目录与参数都是上游来的：写回走的是上游那一条路。
syncPlatformModels("order-demo", ["b-model", KNOWN.id, "a-model"], {
  [KNOWN.id]: { contextWindow: 12345 },
} as never);

const listed = catalogModelsFromRow({ platform: "order-demo" }, () => [], byId);
check(
  "顺序就是行里的顺序（不是排过序的）",
  listed.map((model) => model.id).join(",") === `b-model,${KNOWN.id},a-model`,
  listed.map((model) => model.id).join(","),
);
check("行里的参数优先于代码表", listed[1]?.contextWindow === 12345, JSON.stringify(listed[1]));
check(
  "代码表里其它字段还在（档位、输出上限、名字）",
  listed[1]?.effortOptions?.join(",") === "low,high" &&
    listed[1]?.maxOutputTokens === KNOWN.maxOutputTokens &&
    listed[1]?.displayName === KNOWN.displayName,
  JSON.stringify(listed[1]),
);

section("代码表里没有的 id：只给名字");

const bare = listed[0];
check("名字就是 id", bare?.id === "b-model" && bare?.displayName === "b-model", JSON.stringify(bare));
check(
  "能力与窗口一格都不写（缺键，不是 false / 0）",
  !("reasoning" in bare!) &&
    !("toolCall" in bare!) &&
    !("contextWindow" in bare!) &&
    !("maxOutputTokens" in bare!) &&
    !("effortOptions" in bare!),
  JSON.stringify(bare),
);

finish();
