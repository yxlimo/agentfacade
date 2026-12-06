// lib/zcode/health.ts — what one ZCode account has left, for the health snapshot.
//
// The row is a conclusion (VendorProbe), not the upstream's answer: the panel has
// to tell "the token was refused" from "could not ask this round" from "used up",
// and they look alike. The claim cell comes from the claim step's record, not
// from a second claim (see lib/zcode/auto-claim.ts).

import { mergePendingClaims, zcodeClaimSnapshot } from "./auto-claim.ts";
import { zcodeQuota } from "./credits.ts";
import type { PlatformHealth } from "../upstream/platform-module.ts";
import { platformRows } from "../upstream/provider-kinds.ts";

export const zcodeHealth: PlatformHealth = {
  async refresh(row, snapshot) {
    // 登录时刻不在这里：凭据那一头读的是实时会话（判据在 lib/kinds/zcode.ts 的
    // zcodeRefused），重登之后那个红要立刻消失，等快照刷新太慢。
    platformRows(snapshot, "zcode")[row.id] = {
      quota: await zcodeQuota(300_000, row.id),
      // 领取的结论：成功与失败都存。面板从这一格读出「今天领了没有、为什么
      // 没领成」。它从领取那一步的记处取（进程内存里），不是这里问来的 ——
      // 这里再问一遍就是第二次领取。
      claim: zcodeClaimSnapshot(row.id),
    };
  },
  // 快照还没有的那段窗口里领到的结论先放在内存里（auto-claim 的 pending），
  // 写快照的这一刻并进来 —— 它是**写上游**的结果，丢了就没人知道今天领没领。
  settle(snapshot) {
    mergePendingClaims(snapshot);
  },
};
