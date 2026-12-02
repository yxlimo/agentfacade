// test/minimax/minimax-credits-view.ts — 面板的积分明细与路由的判定要一个口径。
//
//   node --experimental-strip-types test/minimax/minimax-credits-view.ts
//
// 离线：不问任何上游，明细是造出来的快照。
//
// 同一个账号可能「面板有积分、路由判没钱」：路由的判定跳过已过期的条目
// （pointsFromLedger），面板的明细原先不跳过。改一处不改另一处，两边说的
// 就不是同一件事了。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-minimax-credits-view-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");


console.log("");
console.log("面板的积分明细不含已过期的条目");

{
  // Nothing seeds platform rows at startup: create the row this account needs.
  ensureSimulatedPlatform("minimax");
  const account = addAccount({ platform: "minimax", alias: "有积分的账号" });
  const row = provider(account.id!);
  const kind = kindOf("minimax");
  const now = Date.now();

  const snapshot = {
    minimax: {
      [account.id!]: {
        credits: [
          // 已经过期的：平台不会拿它付账，路由的判定也不认它。
          { granted: 100, remaining: 100, consumed: 0, expireAtMs: now - 60_000, creditType: 2 },
          // 还在的。
          { granted: 50, remaining: 40, consumed: 10, expireAtMs: now + 10 * 24 * 3600_000, creditType: 2 },
        ],
      },
    },
  };

  const views = kind && row ? kind.quotas(row, snapshot as never) : [];
  const credits = views[0]?.credits;
  check("有积分明细", Boolean(credits), JSON.stringify(views));

  const lots = credits?.lots ?? [];
  check("明细只有一条", lots.length === 1, JSON.stringify(lots));
  check(
    "剩下的是没过期的那笔",
    lots[0]?.remaining === 40,
    JSON.stringify(lots.map((lot) => lot.remaining)),
  );
  check(
    "剩下的额度也不含过期的那笔",
    credits?.remaining === 40,
    String(credits?.remaining),
  );
  check(
    "note 里说明只算未过期的",
    String(credits?.note ?? "").includes("只算未过期的"),
    String(credits?.note),
  );
}

finish();
