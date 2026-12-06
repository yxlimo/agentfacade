// lib/workbuddy/health.ts — what one WorkBuddy account has left, for the health snapshot.
//
// The snapshot's workbuddy bucket carries the check-in credits and the resource
// ledger; both shapes belong to this platform, not to the admin layer.

import { fetchWorkBuddyCredits } from "./credits.ts";
import { fetchWorkBuddyResources, type WorkBuddySnapshotEntry } from "./resources.ts";
import type { PlatformHealth } from "../upstream/platform-module.ts";
import { platformRows } from "../upstream/provider-kinds.ts";

export const workbuddyHealth: PlatformHealth = {
  async refresh(row, snapshot) {
    // 签到状态与积分账本是两件事：一个是连签，一个是平台自己的余额。
    const credits = await fetchWorkBuddyCredits(row.id);
    const resources = await fetchWorkBuddyResources(row.id);
    platformRows(snapshot, "workbuddy")[row.id] = {
      credits: credits.state === "ok" ? credits.value : null,
      resources,
    } as WorkBuddySnapshotEntry;
  },
};
