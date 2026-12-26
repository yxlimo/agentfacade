// tools/plugin-wiring.ts — 插件独立仓库边界与测试接线检查。
//
//   node --experimental-strip-types tools/plugin-wiring.ts
//
// 为什么有它：插件测试已迁到每个 plugins/<id>/ 自己的仓库根（package.json +
// test/*.e2e.mjs），宿主仓库不再写厂商插件行为测试，也不允许跨插件相对 import。
// 这里把边界钉成判据：每个插件目录都有 README / package.json / 至少一个 e2e，
// 旧的 Node 桩测试不存在，插件源码不跨目录 import，宿主 Go 测试不引用真实
// plugins/ 目录。
//
// 离线：只读仓库里的文件，不跑门禁、不碰网络、不建库。

import "./shared/data-dir-setup.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, finish } from "./shared/harness.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_ROOT = path.join(REPO_ROOT, "plugins");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function repoRelative(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join("/");
}

function relativeImports(body: string): string[] {
  const found: string[] = [];
  const patterns = [
    /(?:^|[^\w$])(?:import|export)\s+[^;]*?\bfrom\s+["']([^"']+)["']/g,
    /(?:^|[^\w$])import\s+["']([^"']+)["']/g,
    /(?:^|[^\w$])import\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of body.matchAll(pattern)) {
      if (match[1].startsWith(".")) found.push(match[1]);
    }
  }
  return found;
}

const pluginDirs = fs
  .readdirSync(PLUGINS_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

console.log("插件仓库边界：");

check("plugins/ 下有插件目录", pluginDirs.length > 0, `找到 ${pluginDirs.length} 个`);

const layoutProblems: string[] = [];
const legacyTests: string[] = [];
const importProblems: string[] = [];

for (const id of pluginDirs) {
  const root = path.join(PLUGINS_ROOT, id);
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) {
    layoutProblems.push(`${id}：缺 package.json`);
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const sdkDep = deps["agentfacade-plugin-test-sdk"];
      if (typeof sdkDep !== "string" || sdkDep.trim() === "" || sdkDep.startsWith("file:")) {
        layoutProblems.push(`${id}：package.json 必须把 agentfacade-plugin-test-sdk 声明为版本依赖，不能指向宿主路径`);
      }
      if (pkg.scripts?.test !== "node --test test/*.e2e.mjs") {
        layoutProblems.push(`${id}：package.json 的 scripts.test 不是 node --test test/*.e2e.mjs`);
      }
    } catch (error) {
      layoutProblems.push(`${id}：package.json 解析失败：${(error as Error).message}`);
    }
  }
  if (!fs.existsSync(path.join(root, "README.md"))) layoutProblems.push(`${id}：缺 README.md`);
  const testDir = path.join(root, "test");
  const e2e = fs.existsSync(testDir)
    ? fs.readdirSync(testDir).filter((name) => name.endsWith(".e2e.mjs"))
    : [];
  if (e2e.length === 0) layoutProblems.push(`${id}：test/ 下没有 *.e2e.mjs`);

  const files = walk(root);
  for (const file of files) {
    const rel = repoRelative(file);
    if (rel.endsWith(".test.mjs") || rel.includes("flush-held-test")) {
      legacyTests.push(rel);
    }
    if (!file.endsWith(".js") && !file.endsWith(".mjs")) continue;
    const body = fs.readFileSync(file, "utf8");
    const inTest = rel.startsWith(`plugins/${id}/test/`);
    for (const spec of relativeImports(body)) {
      const resolved = path.resolve(path.dirname(file), spec);
      const relResolved = path.relative(REPO_ROOT, resolved).split(path.sep).join("/");
      const insidePlugin = relResolved === `plugins/${id}` || relResolved.startsWith(`plugins/${id}/`);
      if (!insidePlugin) {
        importProblems.push(`${rel}：跨插件相对 import ${spec}`);
      }
      if (inTest && (relResolved === `plugins/${id}/index.js` || relResolved === `plugins/${id}/impl.js`)) {
        importProblems.push(`${rel}：测试不得在 Node 里 import 插件源码 ${spec}`);
      }
    }
  }
}

check(
  "每个插件目录都有 README、package.json、SDK 依赖与至少一个 test/*.e2e.mjs",
  layoutProblems.length === 0,
  layoutProblems.join("；")
);
check("插件目录里没有旧的 Node 桩测试", legacyTests.length === 0, legacyTests.join("；"));
check(
  "插件源码/测试不跨插件相对 import，测试不 import 插件源码",
  importProblems.length === 0,
  importProblems.join("；")
);

const goTestHits: string[] = [];
const goRoot = path.join(REPO_ROOT, "go");
const pluginDirPattern = pluginDirs
  .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
// 只认仓库里真实厂商插件的目录/ID；dataDir 下的 plugins/github 是插件安装区，不算。
const realPluginRef = new RegExp(
  `plugins/(?:${pluginDirPattern})\\b|["']plugins["']\\s*,\\s*["'](?:${pluginDirPattern})["']`
);
for (const file of walk(goRoot)) {
  if (!file.endsWith("_test.go")) continue;
  const body = fs.readFileSync(file, "utf8");
  if (realPluginRef.test(body)) goTestHits.push(repoRelative(file));
}
check(
  "宿主 Go 测试不引用真实 plugins/ 目录",
  goTestHits.length === 0,
  goTestHits.join("；")
);

finish();
