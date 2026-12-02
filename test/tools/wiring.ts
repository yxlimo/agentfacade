// test/tools/wiring.ts — 每个用例都得被门禁跑到。
//
//   node --experimental-strip-types test/tools/wiring.ts
//
// 为什么有它：test/sensenova/sensenova.ts 长期不在任何 check:* 组里，等于没人跑
// （新写的用例忘了接线，是最常漏的一段）。这里把「接线」钉成判据：
// 每个 test/**/*-check.ts 都得有 mise 任务跑它，而且那个任务要挂在某个 check:* 组的
// depends 里 —— 只有一个没人依赖的 test:* 任务，同样是没人跑。
//
// 离线：只读仓库里的文件（mise.toml 与 test/ 下的用例），不跑任何门禁、不碰网络。

// 第一个 import：数据目录先隔离（helper 只在没设时才设，见 test/shared/data-dir-setup.ts）
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, finish } from "../shared/harness.ts";
import { parseTomlTasks } from "../../tools/verify-changes.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** 一条 run 里提到的用例脚本。一条 run 可以串多条命令（&& 连着），所以整段扫。 */
const SCRIPT = /test\/[A-Za-z0-9_./-]*\.ts/g;

/**
 * 故意不进任何 check:* 组的任务。
 *
 * 门禁是自动跑的，这些任务要额外的条件，只能手动跑。写在这儿是为了让「没接线」
 * 有个地方可以声明，而不是悄悄漏掉；任务接进门禁后要把这一条删掉。
 */
const MANUAL_TASKS: Record<string, string> = {
  "test:e2e:panel": "要真浏览器与构建好的面板（web/dist），手动跑",
};

/** 仓库里所有的用例脚本：test/ 下的 .ts，test/shared/ 里的是夹具，不算用例。 */
function caseFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !full.split(path.sep).includes("shared")) {
        out.push(path.relative(ROOT, full).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(ROOT, "test"));
  return out.sort();
}

const tasks = parseTomlTasks(fs.readFileSync(path.join(ROOT, "mise.toml"), "utf8"));
const byName = new Map(tasks.map((task) => [task.name, task]));

/** 哪些任务会被某个 check:* 组跑到（含 test:* 之间的依赖链）。 */
function gatedTasks(): Set<string> {
  const gated = new Set<string>();
  const queue = tasks.filter((task) => task.name.startsWith("check:")).flatMap((task) => task.depends);
  while (queue.length > 0) {
    const name = queue.pop() as string;
    if (gated.has(name)) continue;
    gated.add(name);
    const task = byName.get(name);
    if (task) queue.push(...task.depends);
  }
  return gated;
}

const gated = gatedTasks();

/** 每个用例脚本由哪些任务跑。 */
const runners = new Map<string, string[]>();
for (const task of tasks) {
  for (const match of task.run.matchAll(SCRIPT)) {
    const script = match[0];
    runners.set(script, [...(runners.get(script) ?? []), task.name]);
  }
}

console.log("用例接线：");

const files = caseFiles();
check("用例脚本都找得到（守门用例本身没瞎找）", files.length > 0, `找到 ${files.length} 个`);

const unwired: string[] = [];
const ungated: string[] = [];
for (const file of files) {
  const owners = runners.get(file) ?? [];
  if (owners.length === 0) {
    unwired.push(`${file}：没有任何任务跑它`);
    continue;
  }
  if (owners.some((name) => gated.has(name))) continue;
  if (owners.some((name) => MANUAL_TASKS[name])) continue;
  ungated.push(`${file}：只有 ${owners.join(", ")} 跑它，都不在任何 check:* 组里`);
}

check("每个用例都有任务跑它", unwired.length === 0, unwired.join("；"));
check("每个用例都被某个 check:* 组跑到", ungated.length === 0, ungated.join("；"));

// 任务指向的脚本要是没了，那条任务一跑就断 —— 与其等到那时才发现，不如现在说。
const dangling = [...runners.keys()].filter((script) => !files.includes(script));
check("任务指向的用例脚本都在（没有指向已删文件的任务）", dangling.length === 0, dangling.join("；"));

// 手动任务表不许养着已经接进门禁的任务：接了就把这一条删掉。
const stale = Object.keys(MANUAL_TASKS).filter((name) => gated.has(name) || !byName.has(name));
check("手动任务表里没有已经接进门禁（或已经不存在）的任务", stale.length === 0, stale.join("；"));

finish();
