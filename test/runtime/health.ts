// test/runtime/health.ts — 健康快照的刷新是运行时编排，admin 只是转出它的门面
//
//   node --experimental-strip-types test/runtime/health.ts
//
// 为什么钉这两件事：刷新循环从 lib/admin/upstreams/health.ts 搬到了
// lib/runtime/health.ts，但面板与路由读的仍是 lib/admin/upstreams.ts 转出的那几个
// 名字。门面若与本体分叉（门面指向另一份实现，或者有人又往 admin 里抄一份缓存），
// 面板读的快照与定时器刷的快照就是两个缓存 —— 面板显示旧数，而且谁都不会先报错。
//
// 另一条钉方向：runtime 是装配层，它不能反过来引 admin/router/route/catalog 的
// 实现件；那样这一层就又长回了下层的样子。
//
// 全程离线：只 import 模块、读源码，不请求任何上游。

// 第一个 static import：这些模块会走到 store()，数据目录必须已经指好。
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, section, finish } from "../shared/harness.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

const runtimeHealth = await import("../../lib/runtime/health.ts");
const facade = await import("../../lib/admin/upstreams.ts");

section("门面转出去的就是本体那一份");

// 同一个函数对象：门面只是 `export { … } from` 了一下，没有包一层、也没有留副本。
check(
  "refreshHealthSnapshot 是同一个函数",
  facade.refreshHealthSnapshot === runtimeHealth.refreshHealthSnapshot,
  String(facade.refreshHealthSnapshot === runtimeHealth.refreshHealthSnapshot),
);
check(
  "healthSnapshot 是同一个函数",
  facade.healthSnapshot === runtimeHealth.healthSnapshot,
  String(facade.healthSnapshot === runtimeHealth.healthSnapshot),
);
check(
  "freshHealthSnapshot 是同一个函数",
  facade.freshHealthSnapshot === runtimeHealth.freshHealthSnapshot,
  String(facade.freshHealthSnapshot === runtimeHealth.freshHealthSnapshot),
);
check(
  "healthRefreshing 是同一个函数",
  facade.healthRefreshing === runtimeHealth.healthRefreshing,
  String(facade.healthRefreshing === runtimeHealth.healthRefreshing),
);
check(
  "refreshOneForTest 是同一个函数",
  facade.refreshOneForTest === runtimeHealth.refreshOneForTest,
  String(facade.refreshOneForTest === runtimeHealth.refreshOneForTest),
);

section("runtime 不反过来引下层的实现件");

/** 这一份源码里 from 出来的那些目标。 */
function importTargets(source: string): string[] {
  return source
    .split("\n")
    .map((line) => /from\s+"([^"]+)"/.exec(line)?.[1])
    .filter((target): target is string => typeof target === "string");
}

const healthSource = fs.readFileSync(path.join(ROOT, "lib/runtime/health.ts"), "utf8");
const forbidden = ["../admin/", "../router/", "../route/", "../catalog/"];
const reaching = importTargets(healthSource).filter((target) => forbidden.some((prefix) => target.startsWith(prefix)));
check("lib/runtime/health.ts 不引 admin/router/route/catalog", reaching.length === 0, JSON.stringify(reaching));

// 定时器读快照的节奏（HEALTH_CACHE_MS）与「刷一次」都从 runtime 里的那一份拿：
// 引 admin 的门面就把装配层与面板的门面绑在一起了。
const periodicSource = fs.readFileSync(path.join(ROOT, "lib/runtime/periodic.ts"), "utf8");
const periodicReachingAdmin = importTargets(periodicSource).filter((target) => target.includes("admin/upstreams"));
check(
  "lib/runtime/periodic.ts 的健康刷新走 runtime 本体",
  periodicReachingAdmin.length === 0,
  JSON.stringify(periodicReachingAdmin),
);

finish();
