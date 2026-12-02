// test/minimax/credits.ts — MiniMax 的「还能不能用」：plan 额度，或者积分加开关。
//
//   node --experimental-strip-types test/minimax/credits.ts
//
// 离线：上游是本地起的一个假服务，不碰真接口。
//
// 平台在 Token Plan 窗口达限之后，如果账号里有积分、而且「Token Plan 达限后使用
// 积分」这个开关开着，就会继续答（扣积分）；开关关着才回 2067。所以判定是
//
//   可用 = plan 还有额度  或  (积分 > 0 且 开关开)
//
// 覆盖：
//   1. 六种判定：积分与开关的四种组合、读不到退回旧行为、plan 有额度、视频窗口；
//   2. 套餐额度只走会话，没有会话就不打上游。
//
// 剩下的两段主体不在 lib/minimax：判定那一段是 lib/kinds/minimax.ts，套餐额度
// 那一段是 lib/admin/upstreams.ts。按镜像路径它们该落在 test/kinds/ 与
// test/admin/ 下，那两处由别的单子写，所以这段先留在这里。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";
import type { HealthSnapshot } from "../../lib/upstream/provider-kinds.ts";
import type { ProviderRow } from "../../lib/platform/providers.ts";
import type { MiniMaxTokenPlan } from "../../lib/minimax/credits.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "minimax-credits-"));
process.env.FACADE_DATA_DIR = tmp;

/* ------------------------------------------------------------------ *
 * 假上游
 * ------------------------------------------------------------------ */

const DAY = 86_400_000;
const now = Date.now();

/** 会话读套餐额度的那个接口被问了几次。 */
let sessionPlanHits = 0;
/** 旧的 key 路径（开放平台那个接口）被问了几次：不该问了。 */
let keyPlanHits = 0;

const fake = http.createServer((req, res) => {
  const url = req.url ?? "";
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (url.startsWith("/backend/account/token_plan/remains_percent")) {
    sessionPlanHits += 1;
    return send(200, {
      model_remains: [
        {
          model_name: "general",
          start_time: now,
          end_time: now + 5 * 3600_000,
          remains_time: 5 * 3600_000,
          current_interval_used_percent: "0%",
          current_interval_total_percent: "100%",
          weekly_start_time: now,
          weekly_end_time: now + 7 * DAY,
          weekly_remains_time: 7 * DAY,
          current_weekly_used_percent: "10%",
          current_weekly_total_percent: "100%",
        },
      ],
      base_resp: { status_code: 0, status_msg: "success" },
    });
  }

  // 旧的 key 路径：MiniMax Code 不该再走它。
  if (url.startsWith("/v1/token_plan/remains")) {
    keyPlanHits += 1;
    return send(200, {
      model_remains: [],
      base_resp: { status_code: 0 },
    });
  }

  send(404, { base_resp: { status_code: 404 } });
});

await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const fakeBase = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;

// 平台地址在模块加载时读，所以要在 import 之前设好。
process.env.MINIMAX_API_BASE = fakeBase;

/* ------------------------------------------------------------------ *
 * 四、判定
 * ------------------------------------------------------------------ */

await import("../../lib/kinds/index.ts");

// 这个 kind 的判定只读账号 id 与快照：其余几格是行上本来就有的默认值。
const account = {
  id: "minimax",
  kind: "minimax",
  platform: "minimax",
  alias: "",
  region: "",
  enabled: true,
  policy: "single",
  weight: 0,
  createdAt: 0,
  updatedAt: 0,
} satisfies ProviderRow;

const spentPlan = {
  windows: [{ model: "general", intervalPercent: 0, weeklyPercent: 0 }],
};
const freshPlan = {
  windows: [{ model: "general", intervalPercent: 80, weeklyPercent: 70 }],
};

/** 一份快照：plan 窗口 + 积分 + 开关（undefined 就是读不到）。 */
function snapshotWith(
  plan: unknown,
  points: number | null | undefined,
  fallback: boolean | null | undefined,
): HealthSnapshot {
  return {
    minimax: {
      minimax: {
        balance: 0,
        tokenPlan: plan,
        credits: [],
        points: points === undefined ? undefined : { amount: points, at: Date.now() },
        creditFallbackEnabled: fallback === undefined ? undefined : { enabled: fallback, at: Date.now() },
      },
    },
    qoder: {},
    zcode: {},
    workbuddy: {},
    plugins: {},
    // 只填 MiniMax 那一个桶：别的桶这一节不读，省得把它们一个个编出来。
  };
}

const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const kind = kindOf("minimax");
const outOfCredits = (snapshot: HealthSnapshot) => kind?.outOfCredits?.(account, snapshot);

section("plan 见底之后看积分与开关");

check(
  "plan 见底 + 积分 100 + 开关开 → 还能用",
  outOfCredits(snapshotWith(spentPlan, 100, true)) === false,
  String(outOfCredits(snapshotWith(spentPlan, 100, true))),
);
check(
  "plan 见底 + 积分 0 + 开关开 → 没钱",
  outOfCredits(snapshotWith(spentPlan, 0, true)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 0, true))),
);
check(
  "plan 见底 + 积分 100 + 开关关 → 没钱（积分不许自动花）",
  outOfCredits(snapshotWith(spentPlan, 100, false)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 100, false))),
);
check(
  "plan 见底 + 积分读不到 → 退回只看 plan（没钱）",
  outOfCredits(snapshotWith(spentPlan, undefined, true)) === true,
  String(outOfCredits(snapshotWith(spentPlan, undefined, true))),
);
check(
  "plan 见底 + 开关读不到 → 退回只看 plan（没钱）",
  outOfCredits(snapshotWith(spentPlan, 100, undefined)) === true,
  String(outOfCredits(snapshotWith(spentPlan, 100, undefined))),
);
check(
  "plan 还有额度 → 能用，积分多少都不看",
  outOfCredits(snapshotWith(freshPlan, 0, false)) === false,
  String(outOfCredits(snapshotWith(freshPlan, 0, false))),
);

section("视频窗口照旧不参与判定");

const videoFull = {
  windows: [
    { model: "general", intervalPercent: 0, weeklyPercent: 0 },
    { model: "video", intervalPercent: 100, weeklyPercent: 100 },
  ],
};
check(
  "视频窗口满着也不算有钱",
  outOfCredits(snapshotWith(videoFull, 0, true)) === true,
  String(outOfCredits(snapshotWith(videoFull, 0, true))),
);
check(
  "只有视频窗口就没有判定依据",
  outOfCredits(snapshotWith({ windows: [videoFull.windows[1]] }, 0, false)) === false,
  String(outOfCredits(snapshotWith({ windows: [videoFull.windows[1]] }, 0, false))),
);

/* ------------------------------------------------------------------ *
 * 五、套餐额度：只走会话
 * ------------------------------------------------------------------ */

section("套餐额度只走会话");

const { miniMaxCodeTokenPlan } = await import("../../lib/admin/upstreams.ts");
const { setSecret: writeDbSecret } = await import("../../lib/store/index.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("minimax");
// 额度读的是某个账号的会话：参数是账号 id，不是平台名。
const minimaxId = String(addAccount({ platform: "minimax" }).id);
if (!minimaxId) throw new Error("账号没有建出来");

// 没有会话：读不到，也不打上游。
sessionPlanHits = 0;
keyPlanHits = 0;
const noSession = await miniMaxCodeTokenPlan(minimaxId);
check("没有会话就是 missing 结论", noSession?.state === "missing", JSON.stringify(noSession));
check(
  "没有会话就不打上游（连旧的那条路也不走）",
  sessionPlanHits === 0 && keyPlanHits === 0,
  `${sessionPlanHits} ${keyPlanHits}`,
);

// 有会话：读的是会话那个接口。
writeDbSecret(`session:provider:${minimaxId}`, "session", {
  accessToken: "session-token",
  refreshToken: "refresh-token",
  expiresAtMs: Date.now() + 3600_000,
  generation: 1,
  loginAtMs: Date.now(),
});
sessionPlanHits = 0;
keyPlanHits = 0;
const withSession = await miniMaxCodeTokenPlan(minimaxId);
// 「ok」那一份的值是 unknown：这里只读它的那一个窗口表。
const withSessionPlan = withSession?.state === "ok" ? (withSession.value as MiniMaxTokenPlan) : null;
check(
  "有会话就读到了套餐额度",
  withSession?.state === "ok" && withSessionPlan?.windows?.length === 1,
  JSON.stringify(withSession),
);
check(
  "读的是会话那个接口，没走旧的 key 路径",
  sessionPlanHits === 1 && keyPlanHits === 0,
  `${sessionPlanHits} ${keyPlanHits}`,
);

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ *
 * MiniMax Code 的套餐额度（用会话就能读）
 *
 * 额度读的是会话，不是 plan key：每个账号都有会话，所以这一段不依赖任何额外的
 * 凭据。上游是上面那个假服务。
 * ------------------------------------------------------------------ */

section("MiniMax Code 的套餐额度");

{
  const { fetchMiniMaxTokenPlanWithSession } = await import("../../lib/minimax/credits.ts");
  const planProbe = await fetchMiniMaxTokenPlanWithSession("session-token", "cn");
  check("读到了套餐额度", planProbe.state === "ok", JSON.stringify(planProbe));
  const plan = planProbe.state === "ok" ? planProbe.value : null;
  check(
    "一个窗口",
    plan?.windows.length === 1,
    String(plan?.windows.length),
  );
  check(
    "模型名是 general",
    plan?.windows[0]?.model === "general",
    String(plan?.windows[0]?.model),
  );
  check(
    "5 小时窗口：用掉 0% 就是还剩 100%",
    plan?.windows[0]?.intervalPercent === 100,
    String(plan?.windows[0]?.intervalPercent),
  );
  check(
    "周窗口：用掉 10% 就是还剩 90%",
    plan?.windows[0]?.weeklyPercent === 90,
    String(plan?.windows[0]?.weeklyPercent),
  );
  check(
    "5 小时窗口的结束时刻是 ISO",
    typeof plan?.windows[0]?.intervalEndsAt === "string" && plan.windows[0].intervalEndsAt!.endsWith("Z"),
    String(plan?.windows[0]?.intervalEndsAt),
  );
  check(
    "周窗口的结束时刻是 ISO",
    typeof plan?.windows[0]?.weeklyEndsAt === "string" && plan.windows[0].weeklyEndsAt!.endsWith("Z"),
    String(plan?.windows[0]?.weeklyEndsAt),
  );
}


fake.close();
// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
