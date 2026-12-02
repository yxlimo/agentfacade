// test/platform/platforms.ts — 平台这一层（lib/platform/platforms.ts）：表里的行怎么被看见。
//
//   node --experimental-strip-types test/platform/platforms.ts
//
// 离线：临时数据目录，不发请求，不碰真凭据。
//
// 被测的是 lib/platform/platforms.ts 的两个入口：allPlatforms() 与 platformOfAny()。
// 表里的行从哪来（建、删）归 lib/platform/open-platforms.ts 管，这里只问「这一层
// 怎么看它们」：列出来的对不对、查得到的对不对、删了之后还在不在。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "platforms-"));
process.env.FACADE_DATA_DIR = tmp;

const { allPlatforms, platformOfAny } = await import("../../lib/platform/platforms.ts");
const { createOpenPlatform, deleteOpenPlatform, listOpenPlatforms } = await import(
  "../../lib/platform/open-platforms.ts"
);
const { SIMULATED_CLIENTS } = await import("../../lib/upstream/platform-catalog.ts");

/** 目录里没藏起来的模拟客户端：面板上能建的那些。 */
const SEEDED = SIMULATED_CLIENTS.filter((c) => !c.hidden);

/** 平台列表应该有几条：就是表里的行数（代码里的模板名单已清空）。 */
function expectedPlatformCount(): number {
  return listOpenPlatforms().length;
}

/* ------------------------------------------------------------------ *
 * 空库
 * ------------------------------------------------------------------ */

section("空库");

check(
  "空平台列表的查询不报错（读得回空数组）",
  Array.isArray(allPlatforms()) && allPlatforms().length === 0,
  JSON.stringify(allPlatforms().map((p) => p.id)),
);

/* ------------------------------------------------------------------ *
 * 模拟客户端那一族：面板建出来的行，这一层也认得
 * ------------------------------------------------------------------ */

section("模拟客户端那一族");

for (const client of SEEDED) {
  createOpenPlatform({ id: client.id, label: client.label, baseUrl: "", kind: client.kind });
}

for (const client of SEEDED) {
  check(
    `${client.id} 在平台列表里的 kind 也是它`,
    platformOfAny(client.id)?.kind === client.kind,
    String(platformOfAny(client.id)?.kind),
  );
}

/* ------------------------------------------------------------------ *
 * 用户自己建的那一行
 * ------------------------------------------------------------------ */

section("用户自己建的那一行");

const countBeforeCreate = allPlatforms().length;
createOpenPlatform({
  id: "acme",
  label: "Acme",
  baseUrl: "https://api.acme.test/v1",
});
check(
  "平台列表多了一条",
  allPlatforms().length === countBeforeCreate + 1,
  `${allPlatforms().length} vs ${countBeforeCreate}`,
);
check("查得到这个平台", platformOfAny("acme")?.id === "acme", JSON.stringify(platformOfAny("acme")));
check(
  "开放平台的 kind 是 openai",
  platformOfAny("acme")?.kind === "openai",
  String(platformOfAny("acme")?.kind),
);
check("开放平台没有区域", platformOfAny("acme")?.region === "", JSON.stringify(platformOfAny("acme")?.region));

/* ------------------------------------------------------------------ *
 * 列表跟数据源对得上
 * ------------------------------------------------------------------ */

section("列表跟数据源对得上");

check(
  "平台列表跟数据源对得上",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);

/* ------------------------------------------------------------------ *
 * 另一种方言：kind 照行上那一格
 * ------------------------------------------------------------------ */

section("另一种方言");

createOpenPlatform({
  id: "kinds-demo",
  label: "Kinds Demo",
  baseUrl: "https://kinds.test/v1",
  kind: "anthropic",
});
check(
  "平台列表里报的也是它",
  platformOfAny("kinds-demo")?.kind === "anthropic",
  String(platformOfAny("kinds-demo")?.kind),
);

/* ------------------------------------------------------------------ *
 * 删掉以后：这一层也看不到了
 * ------------------------------------------------------------------ */

section("删掉以后");

deleteOpenPlatform("acme");
check(
  "平台列表回到基线",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);
check("查不到了", platformOfAny("acme") === null, JSON.stringify(platformOfAny("acme")));

/* ------------------------------------------------------------------ *
 * 目录坏掉的那一行：照样列得出来
 * ------------------------------------------------------------------ */

section("目录坏掉的那一行");

createOpenPlatform({ id: "broken", label: "坏目录", baseUrl: "https://broken.test/v1" });
check(
  "平台列表照旧",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);

deleteOpenPlatform("broken");
check(
  "清干净了，平台列表回到基线",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
