// test/tools/data-dir-guard.ts — 没有测试可以把库开到默认数据目录。
//
//   node --experimental-strip-types test/tools/data-dir-guard.ts
//
// 判据（只扫 test/*-check.ts，helper 文件本来就不算用例）：
//   1. 「会开库或起网关」：文件里出现 ../lib/** 的静态或动态 import、./harness.ts
//      的 import、startGateway 调用，或者 spawn 的 router-proxy.ts —— 这些都会让
//      store() 在某个时刻读 FACADE_DATA_DIR，默认目录在生产机上就是 /data。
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
//
// 只认代码，不认注释：
//   判据原本直接拿文件原文做正则匹配，于是注释里同一行字也算数：把
//   `process.env.FACADE_DATA_DIR = …` 那一行注释掉，守卫照样放行；把
//   `import "../shared/data-dir-setup.ts"` 注释掉也一样。所以现在先剥掉注释再匹配。
//   剥法见下面 stripSource：按词法走（字符串、模板、正则各自成段），
//   不靠正则硬啃 —— 字符串里的 "//"（URL 里就有）不会被当成行注释，
//   正则里的 "//" 也不会被吃掉。剥完给两个视图，长度与原文一致：
//     code  注释被空格填掉，字符串与正则原样保留；
//     bare  注释、字符串内容、正则内容都被空格填掉，只剩标识符与标点。
//   收紧的是「合规」那一头：
//     形状 a 的赋值、形状 c 的 dataDir: 只在 bare 里找 —— 得是真代码；
//     形状 b 的 helper import 直接从 import 语句里认 —— 扫出来的是 import 的
//     位置与说明符，不是可能出现在注释或字符串里的一段字面文本。
//   「范围」那一头不放宽：哪些文件要查仍按原文（注释里的风险也把文件拖进来，
//   宁可多查一个）—— 剥注释万一出岔子，也不会让某个文件悄悄掉出检查范围，
//   掉出范围等于没人管它。helper 的先后顺序按真代码算：注释不该挡在它前面。
import "../shared/data-dir-setup.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, finish } from "../shared/harness.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** helper 模块的说明符：形状 b 认的就是它（扫 import 语句，不扫字面文本）。 */
const HELPER_MODULE = "../shared/data-dir-setup.ts";
/**
 * 判定用的说明符：`test/<领域>/x.ts` 引 `../shared/…`，再下沉一层（`test/<领域>/<子目录>/x.ts`）
 * 就成了 `../../shared/…`。写死一种层级会让嵌套目录里的正确写法匹配不到 —— 那不是「守卫更严」，
 * 而是判据错位。所以认「末尾是 shared/data-dir-setup.ts」，不管前面几节。
 */
const HELPER_SPEC = /(?:\.\.\/)+shared\/data-dir-setup\.ts$/;
/**
 * 判据只有一个：哪一条 import 是 helper（找不到返回 -1）。判定处与自检都走这里，
 * 于是「把判定改回写死一种层级」这种回退会让自检真的红，而不是只钉住正则本身。
 */
function helperImportAt(imports: { spec: string; at: number }[]): number {
  return imports.find((it) => HELPER_SPEC.test(it.spec))?.at ?? -1;
}
// 层级不写死：测试分在 test/<领域>/ 下，相对路径的 `../` 有几节取决于文件在
// 哪一层。写死 `../lib/` 会让所有下沉一层的文件一个都匹配不到 —— 覆盖范围归零，
// 守卫却照样报通过。所以两条正则都用 `(?:\.\./)+` 吃掉任意多节。
const LIB_IMPORT = /from "(?:\.\.\/)+lib\/|import\("(?:\.\.\/)+lib\//;
const RISK = new RegExp(`${LIB_IMPORT.source}|harness\\.ts"|\\bstartGateway\\b|router-proxy\\.ts`, "g");
const ASSIGNMENT = /process\.env\.FACADE_DATA_DIR\s*(?:\|\|=|\?\?=|=)/;
const IN_PROCESS_LIB = LIB_IMPORT;
const EXPLICIT_DIR = /\bdataDir\s*:|FACADE_DATA_DIR\s*:/;

/* ------------------------------------------------------------------ *
 * 剥注释：让判据只认代码
 * ------------------------------------------------------------------ */

/** 一个 import 语句：它在哪，引的是哪个模块。 */
interface ImportSite {
  /** import 关键字的下标。 */
  at: number;
  /** 模块说明符（字符串里的原值，不含引号）。 */
  spec: string;
}

/** 剥完注释之后的源码。两个视图的长度与下标都跟原文一一对应。 */
interface Stripped {
  /** 注释被空格填掉；字符串与正则原样保留。 */
  code: string;
  /** 注释、字符串内容、正则内容都被空格填掉，只剩标识符与标点。 */
  bare: string;
  /** 源码里真的存在的 import 语句。 */
  imports: ImportSite[];
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
/** 这些词后面可以跟正则；否则 "/" 是除号。 */
const REGEX_AFTER_WORD = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

/** 读一个引号字符串（" 或 '）：返回内容与结束下标。 */
function readQuoted(text: string, start: number): { value: string; end: number } {
  const quote = text[start];
  let j = start + 1;
  let value = "";
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      value += text[j + 1] ?? "";
      j += 2;
      continue;
    }
    if (c === quote) {
      return { value, end: j + 1 };
    }
    if (c === "\n") break;
    value += c;
    j++;
  }
  return { value, end: j };
}

/** 读一个模板字符串（`）：只求结束下标，${} 里的代码整体略过。 */
function readTemplate(text: string, start: number): number {
  let j = start + 1;
  let depth = 0;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (depth === 0) {
      if (c === "`") {
        return j + 1;
      }
      if (c === "$" && text[j + 1] === "{") {
        depth = 1;
        j += 2;
        continue;
      }
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
    } else if (c === '"' || c === "'") {
      j = readQuoted(text, j).end;
      continue;
    } else if (c === "`") {
      j = readTemplate(text, j);
      continue;
    }
    j++;
  }
  return j;
}

/** 读一个正则字面量：返回结束下标；不是正则（顶到行尾）就返回 -1。 */
function readRegex(text: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n") {
      return -1;
    }
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "/") {
      j++;
      while (j < text.length && /[A-Za-z]/.test(text[j])) j++;
      return j;
    }
    j++;
  }
  return -1;
}

/**
 * 剥掉注释，给出两个视图。
 *
 * 为什么自己扫而不用正则：字符串里的 "//"（URL 里就有）、正则里的 "//"、
 * 注释里的引号，都会让「按行砍掉 // 之后的部分」这种做法砍错地方。这里按词法
 * 走一遍：注释、字符串、模板、正则各自成段，段内的斜杠与引号都不算数。
 *
 * 注释与字符串内容填成空格而不是删掉：长度与下标都不变，于是「helper 的 import
 * 在第一个风险 import 之前」这种位置比较还能用原文的下标。
 */
function stripSource(text: string): Stripped {
  const n = text.length;
  const code = text.split("");
  const bare = text.split("");
  const imports: ImportSite[] = [];

  /** 整段填成空格（换行留着，行号不变）。 */
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      if (text[k] !== "\n") {
        code[k] = " ";
        bare[k] = " ";
      }
    }
  };
  /** 只填内容（引号与斜杠留着）。 */
  const blankBody = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      if (text[k] !== "\n") bare[k] = " ";
    }
  };

  let i = 0;
  let prevKind: "none" | "word" | "literal" | "punct" = "none";
  let prevWord = "";
  let prevPunct = "";
  /** 见过 import 关键字，等着后面那个字符串说明符。 */
  let pendingAt = -1;

  const regexAllowed = (): boolean => {
    if (prevKind === "none") {
      return true;
    }
    if (prevKind === "word") {
      return REGEX_AFTER_WORD.has(prevWord);
    }
    if (prevKind === "literal") {
      return false;
    }
    return !")]}".includes(prevPunct);
  };

  while (i < n) {
    const c = text[i];

    // 行注释
    if (c === "/" && text[i + 1] === "/") {
      let j = i + 2;
      while (j < n && text[j] !== "\n") j++;
      blank(i, j);
      i = j;
      continue;
    }

    // 块注释
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const j = close < 0 ? n : close + 2;
      blank(i, j);
      i = j;
      continue;
    }

    // 正则字面量（斜杠不是除号时才算）
    if (c === "/" && regexAllowed()) {
      const end = readRegex(text, i);
      if (end > i) {
        blankBody(i, end);
        i = end;
        prevKind = "literal";
        continue;
      }
    }

    // 字符串
    if (c === '"' || c === "'") {
      const { value, end } = readQuoted(text, i);
      blankBody(i + 1, end - 1);
      if (pendingAt >= 0) {
        imports.push({ at: pendingAt, spec: value });
        pendingAt = -1;
      }
      i = end;
      prevKind = "literal";
      continue;
    }

    // 模板字符串
    if (c === "`") {
      const end = readTemplate(text, i);
      blankBody(i + 1, end - 1);
      i = end;
      prevKind = "literal";
      continue;
    }

    // 标识符
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < n && IDENT_PART.test(text[j])) j++;
      const word = text.slice(i, j);
      if (word === "import") {
        let k = j;
        while (k < n && /\s/.test(text[k])) k++;
        // import.meta 不是 import 语句
        if (text[k] !== ".") pendingAt = i;
      }
      prevKind = "word";
      prevWord = word;
      i = j;
      continue;
    }

    // 数字
    if (c >= "0" && c <= "9") {
      let j = i;
      while (j < n && /[0-9A-Za-z_.]/.test(text[j])) j++;
      i = j;
      prevKind = "literal";
      continue;
    }

    // 其它字符
    if (c === ";") pendingAt = -1;
    prevKind = "punct";
    prevPunct = c;
    i++;
  }

  return { code: code.join(""), bare: bare.join(""), imports };
}

/* ------------------------------------------------------------------ *
 * 剥注释器的自测
 *
 * 这几条是判据的行为约定：坏了就直接抛（不占 check 计数，守卫照样红）。
 * 样例里的路径都不带 "../lib/" 之类的风险形状，免得守卫扫自己时多出风险。
 * ------------------------------------------------------------------ */
{
  const commented = [
    '// process.env.FACADE_DATA_DIR = "/tmp/x";',
    '// import "../shared/data-dir-setup.ts";',
  ].join("\n");
  const s1 = stripSource(commented);
  assert.equal(ASSIGNMENT.test(s1.bare), false, "注释掉的赋值不算隔离");
  assert.equal(
    s1.imports.some((it) => it.spec === HELPER_MODULE),
    false,
    "注释掉的 helper import 不算 helper",
  );

  const blocked = [
    '/* process.env.FACADE_DATA_DIR = "/tmp/x"; */',
    '/* import "../shared/data-dir-setup.ts"; */',
  ].join("\n");
  const s2 = stripSource(blocked);
  assert.equal(ASSIGNMENT.test(s2.bare), false, "块注释里的赋值不算隔离");
  assert.equal(
    s2.imports.some((it) => it.spec === HELPER_MODULE),
    false,
    "块注释里的 helper import 不算 helper",
  );

  const url = 'const u = "https://example.com/x"; process.env.FACADE_DATA_DIR = "/tmp/z";';
  const s3 = stripSource(url);
  assert.equal(ASSIGNMENT.test(s3.bare), true, "字符串里的 // 不能把同一行后面的代码吃掉");
  assert.equal(s3.bare.includes("example.com"), false, "字符串内容不进 bare 视图");

  const real = ['import "../shared/data-dir-setup.ts";', 'import { x } from "../libx/store.ts";'].join("\n");
  const s4 = stripSource(real);
  assert.equal(s4.imports.length, 2, "两个 import 都要认出来");
  assert.equal(s4.imports[0].spec, HELPER_MODULE, "helper import 的说明符认得对");
  assert.equal(s4.imports[0].at, 0, "helper import 的位置认得对");
  assert.equal(s4.bare.includes(HELPER_MODULE), false, "字符串内容不进 bare 视图");

  // 嵌套一层（test/<领域>/<子目录>/x.ts）引的是 "../../shared/…"。判据要是只认
  // 一种层级，这些文件会被判成「没隔离」—— 而它们的写法本来就是对的。
  const nested = ['import "../../shared/data-dir-setup.ts";', 'import { x } from "../../libx/store.ts";'].join("\n");
  const s5 = stripSource(nested);
  assert.equal(helperImportAt(s5.imports), 0, "嵌套一层的 helper import 也要认出来（判定处走同一个函数）");
}
// 递归收 test/** 下的用例：用例按领域分在 test/<领域>/ 里，只读自己那一层
// （HERE）会安静地把覆盖范围缩到 10 个文件，剩下的没人管 —— 覆盖缩水比报红坏。
const TEST_ROOT = path.join(HERE, "..");
function collectChecks(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectChecks(full));
    } else if (entry.name.endsWith(".ts") && !full.split(path.sep).includes("shared")) {
      out.push(path.relative(TEST_ROOT, full));
    }
  }
  return out.sort();
}
const files = collectChecks(TEST_ROOT);
let inScope = 0;

console.log("");
console.log("会开库/起网关的测试，数据目录必须先隔离");

for (const name of files) {
  const text = fs.readFileSync(path.join(TEST_ROOT, name), "utf8");
  // 先剥注释：合规判据只认代码。
  const src = stripSource(text);
  // 范围按原文：注释里的风险也把文件拖进来（宁可多查），剥注释出岔子也不会
  // 让某个文件悄悄掉出检查范围 —— 掉出范围等于没人管它。
  const rawRisks = [...text.matchAll(RISK)].map((m) => m.index ?? 0);
  if (rawRisks.length === 0) continue;
  inScope++;

  // 顺序按真代码：注释不该挡在 helper 的 import 前面。没有真风险时没有先后。
  const codeRisks = [...src.code.matchAll(RISK)].map((m) => m.index ?? 0);
  const firstRisk = codeRisks.length > 0 ? Math.min(...codeRisks) : Number.POSITIVE_INFINITY;
  // 形状 b：helper 的 import 得是源码里真的 import 语句。
  const helperAt = helperImportAt(src.imports);
  const shapeA = ASSIGNMENT.test(src.bare);
  const shapeB = helperAt >= 0 && helperAt < firstRisk;
  const shapeC = !IN_PROCESS_LIB.test(text) && EXPLICIT_DIR.test(src.bare);
  const isolated = shapeA || shapeB || shapeC;
  if (process.env.FACADE_GUARD_SHAPES) {
    const shape = shapeA ? "a" : shapeB ? "b" : shapeC ? "c" : "none";
    console.log(`  形状 ${shape} ${name}`);
  }
  check(
    `${name} 不会写到默认数据目录`,
    isolated,
    isolated ? undefined : "缺少 process.env.FACADE_DATA_DIR 赋值，也没有在首个风险 import 前引 data-dir-setup.ts",
  );
}

console.log(`扫描 ${files.length} 个 *-check.ts，其中 ${inScope} 个会开库或起网关`);
finish();
