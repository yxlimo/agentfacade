// test/route/health-cooldown.ts — /health 要说得出哪个账号在冷却。
//
//   node --experimental-strip-types test/route/health-cooldown.ts
//
// 离线：起的是本进程里的网关，只读自己的数据库，不问任何上游。
//
// 查的是面板与网关对不上的那种事：面板说 READY，网关答 503「冷却中」。
// 冷却是按账号记的，所以 /health 的账号那一行要带着它 —— 到什么时候为止、
// 为什么。
//
// Placement: what the assertions check is lib/router/app.ts (the /health
// answer the gateway itself writes), so the mirror path is
// test/router/app.ts. That directory belongs to another domain, so this wave
// only annotated the file and left it here.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-health-cooldown-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { app } = await import("../../lib/router/app.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("minimax");
const { setCooldown } = await import("../../lib/route/cooldown.ts");

/** 起一个真的网关（本进程里）：/health 是它答的。 */
const server = app.listen(0);
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}`;

/** /health 里的一个账号。 */
interface HealthAccount {
  id?: string;
  /** 冷却到什么时候（没在冷却时是 null）。 */
  cooldown?: { untilMs?: number; reason?: string } | null;
}

/** /health 的答复：这些用例读得到的那几个字段。 */
interface HealthBody {
  status?: string;
  /** 每个平台一行。 */
  upstreams?: Record<string, { accounts?: HealthAccount[] }>;
}

async function health(): Promise<HealthBody> {
  const res = await fetch(`${base}/health`);
  return res.json();
}


/** /health 里某个平台的某个账号。 */
function accountOf(body: HealthBody, platform: string, accountId: string): HealthAccount | null {
  const accounts = body?.upstreams?.[platform]?.accounts ?? [];
  return accounts.find((row) => row?.id === accountId) ?? null;
}

section("/health 看得见冷却");

{
  const cooled = addAccount({ platform: "minimax", alias: "冷却的账号" });
  const plain = addAccount({ platform: "minimax", alias: "没冷却的账号" });
  const until = Date.now() + 5 * 60_000;
  setCooldown(cooled.id!, until, "quota");

  const body = await health();
  check("/health 答了", body?.status === "ok", JSON.stringify(body?.status));

  const cooling = accountOf(body, "minimax", cooled.id!);
  check("冷却的账号在 /health 里", cooling !== null, cooled.id!);
  check(
    "它带着冷却状态",
    cooling?.cooldown?.untilMs === until && cooling?.cooldown?.reason === "quota",
    JSON.stringify(cooling?.cooldown),
  );

  const free = accountOf(body, "minimax", plain.id!);
  check("没冷却的账号 cooldown 是 null", free !== null && free?.cooldown === null, JSON.stringify(free?.cooldown));
}

server.close();
finish();
