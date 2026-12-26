// tools/verify-changes.ts — 按 diff 决定要跑哪些门禁并顺序跑它们。
//
//   node --experimental-strip-types tools/verify-changes.ts [--plan] [--base <rev>]
//   node --experimental-strip-types tools/verify-changes.ts --files a,b,c
//
// 判据只有一条：路径命中哪张表，就跑对应门禁；不认识的路径从严跑全量 check。
// 仓库只剩 Go 网关、web 面板、plugins 与少量工具脚本，旧 TS lib/test 规则已删除。

import { spawnSync, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface Rule {
  id: string;
  tasks: string[];
  patterns: RegExp[];
}

const glob = (pattern: string): RegExp => {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
};

const RULES: Rule[] = [
  {
    id: "proto",
    tasks: ["proto", "check:go", "check:web"],
    patterns: [glob("proto/**")],
  },
  {
    id: "web",
    tasks: ["check:web", "test:panel:e2e:typecheck"],
    patterns: [glob("web/**")],
  },
  {
    id: "go",
    tasks: ["check:go"],
    patterns: [glob("go/**")],
  },
  {
    id: "extensions",
    tasks: ["check:extensions"],
    patterns: [glob("extensions/**")],
  },
  {
    id: "plugins",
    tasks: ["check:plugins"],
    patterns: [glob("plugins/**"), glob("tools/plugin-test-sdk/**")],
  },
  {
    id: "misc",
    tasks: ["check:misc"],
    patterns: [
      glob("tools/check-privacy.ts"),
      glob("tools/verify-changes.ts"),
      glob("tools/verify-image.ts"),
      glob("tools/plugin-wiring.ts"),
      glob("tools/test/**"),
      glob("tools/shared/**"),
      glob("e2e/fixtures/**"),
    ],
  },
  {
    id: "panel-e2e",
    tasks: ["test:panel:e2e:typecheck"],
    patterns: [
      glob("e2e/tests/**"),
      glob("e2e/e2e.config.ts"),
      glob("e2e/panel-e2e-app.sh"),
      glob("e2e/tsconfig.e2e.json"),
    ],
  },
  {
    id: "docs",
    tasks: ["privacy"],
    patterns: [glob("README.md"), glob("README.zh.md"), glob("docs/**"), glob("AGENTS.md"), glob("CONVENTIONS.md")],
  },
  {
    id: "ci",
    tasks: ["check"],
    patterns: [
      glob("mise.toml"),
      glob(".github/**"),
      glob("Dockerfile"),
      glob(".dockerignore"),
      glob(".pi/worktree-setup.sh"),
      glob("e2e/package.json"),
      glob("e2e/pnpm-lock.yaml"),
      glob("e2e/tsconfig.json"),
      glob("e2e/tsconfig.e2e.json"),
      glob("web/package.json"),
      glob("web/pnpm-lock.yaml"),
    ],
  },
];

const ORDER = [
  "privacy",
  "proto",
  "check:go",
  "check:extensions",
  "check:plugins",
  "check:misc",
  "check:web",
  "test:panel:e2e:typecheck",
  "check",
];

/** 路径 -> 门禁清单（纯函数，测试直接调）。未知路径走全量 check。 */
export function planTasks(files: string[]): string[] {
  const chosen = new Set<string>();
  for (const raw of files) {
    const file = raw.replace(/^\.\//, "");
    if (!file) continue;
    const matched = RULES.filter((rule) => rule.patterns.some((pattern) => pattern.test(file)));
    if (matched.length === 0) {
      chosen.add("check");
      continue;
    }
    for (const rule of matched) for (const task of rule.tasks) chosen.add(task);
  }
  if (chosen.has("check")) return ["check"];
  return ORDER.filter((task) => chosen.has(task));
}

export function runTasks(tasks: string[]): number {
  for (const task of tasks) {
    console.log(`\n── mise run ${task} ──`);
    const result = spawnSync("mise", ["run", task], { cwd: ROOT, stdio: "inherit" });
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

function changedFiles(base: string | null): string[] {
  const args = ["diff", "--name-only"];
  if (base) args.push(base);
  const out = execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  const files = out.split("\n").map((line) => line.trim()).filter(Boolean);
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return [...new Set([...files, ...untracked])];
}

function resolveBase(explicit: string | null): string | null {
  if (explicit) return explicit;
  try {
    execFileSync("git", ["rev-parse", "--verify", "main"], { cwd: ROOT, stdio: "ignore" });
    return execFileSync("git", ["merge-base", "HEAD", "main"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "origin/main"], { cwd: ROOT, encoding: "utf8" }).trim();
    } catch {
      return "HEAD~1";
    }
  }
}

function main(): number {
  const args = process.argv.slice(2);
  const plan = args.includes("--plan");
  const fileArgIndex = args.indexOf("--files");
  const baseIndex = args.indexOf("--base");
  const base = baseIndex >= 0 ? args[baseIndex + 1] : null;
  const files = fileArgIndex >= 0 ? (args[fileArgIndex + 1] ?? "").split(",").filter(Boolean) : changedFiles(resolveBase(base));
  const tasks = planTasks(files);
  if (plan) {
    console.log(tasks.join(" "));
    return 0;
  }
  return runTasks(tasks);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
