// test/minimax/oauth.ts — oauth.ts loads, whichever entry comes first.
//
//   node --experimental-strip-types test/minimax/oauth.ts
//
// lib/minimax/auth.ts, oauth.ts and transport.ts are in one import cycle
// (auth → oauth → providers → platforms → kinds → transport → auth). A
// constant read across that cycle while a module loads can hit a binding that
// is not initialized yet, and the process dies before it serves anything.
//
// So the load order is the thing under test: oauth.ts is loaded first in its
// own process, and the order is flipped for the pairs that used to break.
// Nothing touches the network.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "../shared/harness.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Each load runs in its own process: a module that was already loaded cannot
// be loaded "first" again, and the failure this guards against happens only
// at module-evaluation time.
function loadAs(entry: string): { ok: boolean; out: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-cycle-"));
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        `await import(${JSON.stringify(path.join(ROOT, "lib/minimax", entry))}); console.log("ok");`,
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, FACADE_DATA_DIR: dataDir },
      },
    );
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    return { ok: r.status === 0 && r.stdout?.trim() === "ok", out };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// Two modules in one process, in the given order.
function loadPair(first: string, second: string): { ok: boolean; out: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-cycle-"));
  try {
    const r = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "-e",
        `await import(${JSON.stringify(path.join(ROOT, "lib/minimax", first))});` +
          `await import(${JSON.stringify(path.join(ROOT, "lib/minimax", second))});` +
          `console.log("ok");`,
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, FACADE_DATA_DIR: dataDir },
      },
    );
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
    return { ok: r.status === 0 && r.stdout?.trim() === "ok", out };
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

console.log("单个入口");

{
  const r = loadAs("oauth.ts");
  check("从 oauth.ts 加载不崩", r.ok, r.out);
}

console.log("");
console.log("先加载谁都行");

{
  const r = loadPair("auth.ts", "oauth.ts");
  check("先 auth.ts 再 oauth.ts", r.ok, r.out);
}

{
  const r = loadPair("transport.ts", "oauth.ts");
  check("先 transport.ts 再 oauth.ts", r.ok, r.out);
}

finish();
