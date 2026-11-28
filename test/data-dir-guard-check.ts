// test/data-dir-guard-check.ts — 没有测试可以把库开到默认数据目录。
//
//   node --experimental-strip-types test/data-dir-guard-check.ts
//
// 判据（只扫 test/*-check.ts，helper 文件本来就不算用例）：
//   1. 「会开库或起网关」：文件里出现 ../lib/** 的静态或动态 import、./harness.ts
//      的 import、startGateway 调用，或者 spawn 的 router-proxy.ts —— 这些都会让
//      store() 在某个时刻读 FACADE_DATA_DIR，默认目录在生产机上就是 /data。
//   2. 合规有两种形状，都算给变量赋了值：
//   2. 合规有三种形状：
//      a. 文件自己写 process.env.FACADE_DATA_DIR = …（usage-check.ts 那一种）；
//      b. 文件第一个 import 是 ./data-dir-setup.ts（intern-ai-check.ts 那一种）；
//      c. 不在进程内 import ../lib/** 的文件，给网关/子进程显式传 dataDir 或
//         env.FACADE_DATA_DIR —— 那条子进程用不着默认目录。
//      b 不是白名单，而是必需的机制：ESM 静态 import 先于本文件的顶层赋值求值，
//      intern-ai / zcode / sensenova / snapshot-entry / admin-state / session-balance
//      这六个文件在静态求值阶段就开了库，晚写的赋值救不了它们 —— 实测 HOME 下会出现
//      .agentfacade。所以 helper 的 import 必须在第一个风险 import 之前；helper 自己
//      只在该变量未设时才设，同一个进程重复 import 只会求值一次，是幂等的。
//   3. 形 c 的「显式目录」不是放行 in-process 库：只要文件还 import ../lib/**，
//      子进程那点 env 管不到本进程静态求值时已经打开的库，必须走 a 或 b。

import "./data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, finish } from "./harness.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_IMPORT = 'import "./data-dir-setup.ts"';
const RISK = /from "\.\.\/lib\/|import\("\.\.\/lib\/|from "\.\/harness\.ts"|\bstartGateway\b|router-proxy\.ts/g;
const ASSIGNMENT = /process\.env\.FACADE_DATA_DIR\s*(?:\|\|=|\?\?=|=)/;
const IN_PROCESS_LIB = /from "\.\.\/lib\/|import\("\.\.\/lib\//;
const EXPLICIT_DIR = /\bdataDir\s*:|FACADE_DATA_DIR\s*:/;

const files = fs.readdirSync(HERE).filter((name) => name.endsWith("-check.ts")).sort();
let inScope = 0;

console.log("");
console.log("会开库/起网关的测试，数据目录必须先隔离");

for (const name of files) {
  const text = fs.readFileSync(path.join(HERE, name), "utf8");
  const risks = [...text.matchAll(RISK)].map((m) => m.index ?? 0);
  if (risks.length === 0) continue;
  inScope++;

  const firstRisk = Math.min(...risks);
  const helperAt = text.indexOf(HELPER_IMPORT);
  const isolated =
    ASSIGNMENT.test(text) ||
    (helperAt >= 0 && helperAt < firstRisk) ||
    (!IN_PROCESS_LIB.test(text) && EXPLICIT_DIR.test(text));
  check(
    `${name} 不会写到默认数据目录`,
    isolated,
    isolated ? undefined : "缺少 process.env.FACADE_DATA_DIR 赋值，也没有在首个风险 import 前引 data-dir-setup.ts",
  );
}

console.log(`扫描 ${files.length} 个 *-check.ts，其中 ${inScope} 个会开库或起网关`);
finish();
