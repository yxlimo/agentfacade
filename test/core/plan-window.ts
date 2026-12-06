// test/core/plan-window.ts — 套餐窗口的恢复时间不取视频那一格。
//
//   node --experimental-strip-types test/core/plan-window.ts
//
// 离线：不连上游，只有一份手写的套餐快照。
//
// 平台按窗口报额度：general 管文本、video 管视频。文本额度用完的时候，视频
// 窗口往往还是满的 —— 而且它的结束时间更早。冷却要是把这个更早的时间当成
// 账号的恢复时间，账号会被提前叫起来干活，然后又被拒。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "plan-window-"));
process.env.FACADE_DATA_DIR = tmp;

const GENERAL_INTERVAL_ENDS = "2026-10-27T08:15:06.384Z";
const GENERAL_WEEKLY_ENDS = "2026-10-31T16:00:24.293Z";
// 视频窗口结束得比文本窗口早 —— 不排掉的话，恢复时间会取到这个时间。
const VIDEO_INTERVAL_ENDS = "2026-10-27T08:05:00.000Z";
const VIDEO_WEEKLY_ENDS = "2026-11-01T16:00:00.000Z";

const plan = {
  windows: [
    {
      model: "general",
      intervalPercent: 0,
      weeklyPercent: 70,
      intervalEndsAt: GENERAL_INTERVAL_ENDS,
      weeklyEndsAt: GENERAL_WEEKLY_ENDS,
    },
    {
      model: "video",
      intervalPercent: 100,
      weeklyPercent: 100,
      intervalEndsAt: VIDEO_INTERVAL_ENDS,
      weeklyEndsAt: VIDEO_WEEKLY_ENDS,
    },
  ],
};

const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { planWindowEndsAt, isIgnoredPlanWindow } = await import("../../lib/platform/plan-window.ts");

section("冷却不取视频窗口的结束时间");

putHealthSnapshot({ minimax: { minimax: { balance: 0, tokenPlan: plan, credits: [] } } } as any);
const now = Date.parse("2026-10-27T08:00:00.000Z");
const endsAt = planWindowEndsAt("minimax", now);
check(
  "取的是文本窗口的 5 小时结束时间",
  endsAt === Date.parse(GENERAL_INTERVAL_ENDS),
  `${endsAt} ${endsAt ? new Date(endsAt).toISOString() : ""}`,
);

const withoutGeneral = {
  minimax: { minimax: { balance: 0, tokenPlan: { windows: [plan.windows[1]] }, credits: [] } },
} as any;
putHealthSnapshot(withoutGeneral);
check("只剩视频窗口就没有恢复时间", planWindowEndsAt("minimax", now) === null, String(planWindowEndsAt("minimax", now)));

// 「哪些窗口不算」这条判据本身。它与上面的恢复时间是同一件事的两面：上面问
// 「视频窗口的结束时间算不算数」，这里问「这个窗口算不算数」。判据原本住在
// lib/route/cooldown.ts，为了不把 kinds 拖回 route 层，搬进了这一层；搬完之后
// 上面那一段与这一段都必须绿。
section("哪些窗口不算：视频不算，文本算");

check("model 是 video：不算", isIgnoredPlanWindow({ model: "video" }) === true, "video");
check("视图里叫 label：一样不算（同一个窗口的两种叫法）", isIgnoredPlanWindow({ label: "video" }) === true, "label");
check(
  "大小写与空白不影响判断",
  isIgnoredPlanWindow({ model: "  VIDEO " }) === true,
  JSON.stringify({ model: "  VIDEO " }),
);
check("model 是 general：算（那是文本额度）", isIgnoredPlanWindow({ model: "general" }) === false, "general");
check("没有名字的窗口不算被无视", isIgnoredPlanWindow({}) === false, "{}");
check("不是对象（快照里手写的值）：不算被无视", isIgnoredPlanWindow(null) === false, "null");

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
