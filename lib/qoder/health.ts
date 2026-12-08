// lib/qoder/health.ts — what one Qoder account has left, for the health snapshot.
//
// The snapshot's qoder bucket is a vendor fact (an account status next to a
// credit probe), so the shape is written here rather than in the admin layer.

import { checkAccountHealth, fetchQoderCredits } from "./credits.ts";
import type { PlatformHealth } from "../upstream/platform-plugin.ts";
import { platformRows } from "../upstream/provider-kinds.ts";

export const qoderHealth: PlatformHealth = {
  async refresh(row, snapshot) {
    let account: unknown;
    try {
      account = await checkAccountHealth(row.id);
    } catch (e) {
      account = { region: row.region, usable: false, reason: (e as Error)?.message };
    }
    const probe = await fetchQoderCredits(row.id);
    platformRows(snapshot, "qoder")[row.id] = {
      account,
      credits: probe.state === "ok" ? probe.value : null,
      quota: probe,
    };
  },
};
