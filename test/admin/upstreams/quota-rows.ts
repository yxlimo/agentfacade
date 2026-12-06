// test/admin/upstreams/quota-rows.ts — 快照按 Provider id 取（不是按 kind）
import "../../shared/data-dir-setup.ts";
import { snapshotEntry } from "../../../lib/admin/upstreams.ts";
import { check, finish } from "../../shared/harness.ts";
import type { HealthSnapshot } from "../../../lib/upstream/provider-kinds.ts";

/**
 * 故意只给一部分的快照：接口要的是完整的 HealthSnapshot，这里测的是
 * 「按 Provider id 取」这一件事，所以造一份最小的。
 */
const snapshot = {
  platforms: {
    minimax: { minimax: { balance: { availableCny: 42 }, tokenPlan: { windows: [1, 2] } } },
    tokenrhythm: { tokenrhythm: { tenants: [{ index: 1, credential: { status: "authenticated" } }] } },
    qoder: { "qoder-cn": { account: { uid: "x" }, credits: { total: 100 } } },
  },
} as unknown as HealthSnapshot;


check(
  "按 Provider id 取得到那一份",
  snapshotEntry(snapshot, "minimax", "minimax")?.balance?.availableCny === 42,
  JSON.stringify(snapshotEntry(snapshot, "minimax", "minimax")),
);
check(
  "按 kind 取不到（这是那个 bug）",
  snapshotEntry(snapshot, "minimax", "global") === null,
  JSON.stringify(snapshotEntry(snapshot, "minimax", "global")),
);
check(
  "中转站的租户取得到",
  snapshotEntry(snapshot, "tokenrhythm", "tokenrhythm")?.tenants?.length === 1,
  JSON.stringify(snapshotEntry(snapshot, "tokenrhythm", "tokenrhythm")),
);
check(
  "Qoder 中国区取得到",
  snapshotEntry(snapshot, "qoder", "qoder-cn")?.credits?.total === 100,
  JSON.stringify(snapshotEntry(snapshot, "qoder", "qoder-cn")),
);
check("没有快照就是没有", snapshotEntry(null, "minimax", "minimax") === null);
finish();
