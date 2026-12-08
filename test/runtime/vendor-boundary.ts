// test/runtime/vendor-boundary.ts — 厂商目录不许引 router。
//
//   node --experimental-strip-types test/runtime/vendor-boundary.ts
//
// 离线：只读仓库文件，不开库、不碰网络。

// 第一个 import：数据目录先隔离（helper 只在没设时才设，见 test/shared/data-dir-setup.ts）
import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "../shared/harness.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const VENDORS = [
  "minimax",
  "qoder",
  "workbuddy",
  "zcode",
  "sensenova",
  "intern-ai",
  "tokenrhythm",
  "qiniu",
  "xinghuo",
];

/** import 源与动态 import：import … from "…" 与 import("…")。 */
// 覆盖三种形状：import … from "…"、import("…")、副作用 import "…"（一开始漏了
// 第三种，变异里用的是它，跑了假绿）。
const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/** 把 import 目标解析成绝对路径，再判断它是不是落在 lib/router/ 下。 */
function targetsRouter(file: string, target: string): boolean {
  const resolved = path.resolve(path.dirname(file), target);
  const rel = path.relative(path.join(ROOT, "lib", "router"), resolved);
  // 不在 lib/router/ 下的目标，relative 会以 .. 开头（或为空）。
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const offenders: string[] = [];
for (const vendor of VENDORS) {
  const dir = path.join(ROOT, "lib", vendor);
  if (!fs.existsSync(dir)) continue;
  const walk = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const source = fs.readFileSync(full, "utf8");
      for (const match of source.matchAll(IMPORT)) {
        const target = match[1];
        if (!target.startsWith(".")) continue;
        if (targetsRouter(full, target)) {
          offenders.push(`${path.relative(ROOT, full)} → ${target}`);
        }
      }
    }
  };
  walk(dir);
}

check(
  "厂商目录没有指向 lib/router/ 的 import",
  offenders.length === 0,
  offenders.join("；") || "干净",
);

finish();
