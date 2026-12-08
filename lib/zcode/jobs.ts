// lib/zcode/jobs.ts — ZCode's own entries on the periodic timer.
//
// The claim of the activity allowance is a step of its own, apart from the
// check-in: a check-in hands out points, a claim takes campaign allowance, and
// mixing them would make the panel's check-in page call one the other. The switch
// inside runZcodeAutoClaim decides whether anything is sent at all.

import { runZcodeAutoClaim, ZCODE_CLAIM_INTERVAL_MS } from "./auto-claim.ts";
import type { PlatformPeriodicJob } from "../upstream/platform-plugin.ts";

export const zcodeClaimJob: PlatformPeriodicJob = {
  // 领取半小时一次（活动名额按天放）。
  id: "claim",
  intervalMs: ZCODE_CLAIM_INTERVAL_MS,
  run: () => runZcodeAutoClaim(),
};
