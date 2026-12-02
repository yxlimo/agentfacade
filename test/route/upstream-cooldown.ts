// test/route/upstream-cooldown.ts — 面板要看得见冷却。
//
//   node --experimental-strip-types test/route/upstream-cooldown.ts
//
// 离线：临时数据目录，不起网关，不碰真平台，不花额度。
//
// 为什么要有这个：冷却表里明明记着「这个账号在冷却」，面板却说「就绪」，
// 而网关实际回 503 —— 面板说的与路由做的不一致，排查时只能去翻日志。
//
// 覆盖：
//   1. 正常账号：READY，没有冷却；
//   2. 冷却中：COOLING + 截止时刻 + 机器词 + 恢复时间 + 账号计数；
//   3. 两个账号只有一个在冷却：平台还是 READY，但账号那一行带冷却；
//   4. 额度用尽 + 冷却：额度优先（OUT_OF_CREDITS），冷却字段仍然填；
//   5. 冷却已过期：回到 READY；
//   6. 平台还能接：账号计数说清是几个账号里的几个在冷却；
//   7. 额度用尽：平台自己说得出什么时候回来（Qoder 的重置时间）；
//   8. 额度用尽但平台说不出来（WorkBuddy）：恢复时间留空，不猜；
//   9. 冷却与额度同时存在：恢复时间取早的那个。
//
// Placement: what the assertions check is lib/admin/service.ts (the panel
// column: state, cooldown fields, counters) plus lib/core/health-cache.ts
// (the quota snapshot), so the mirror path is test/admin/service.ts. That
// directory belongs to another domain, so this wave only annotated the file
// and left it here.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HandlerContext } from "@connectrpc/connect";
import { check, finish } from "../shared/harness.ts";

/** 面板服务给的上游那一行（面板服务给的初值形状）。 */
type UpstreamRow = NonNullable<
  Awaited<ReturnType<NonNullable<typeof adminService.listUpstreams>>>["upstreams"]
>[number];

/** 面板服务给的账号那一行。 */
type AccountRow = NonNullable<NonNullable<UpstreamRow["accounts"]>[number]>;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upstream-cooldown-"));
process.env.FACADE_DATA_DIR = tmp;


const { setSecret } = await import("../../lib/store/index.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("qoder");
ensureSimulatedPlatform("qoder-cn");
ensureSimulatedPlatform("workbuddy-cn");
const { setCooldown, clearCooldown } = await import("../../lib/route/cooldown.ts");
const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");
const { adminService } = await import("../../lib/admin/service.ts");
const { publishedModels, savePublishedModel } = await import("../../lib/admin/models.ts");
const { TargetBlocker, UpstreamState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

// 进程内直调管理服务：没有 HTTP 上下文可给。
const noContext = {} as HandlerContext;
const { create } = await import("@bufbuild/protobuf");
const { ListUpstreamsRequestSchema } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

const now = Date.now();
const year = now + 365 * 24 * 3600 * 1000;

/** 一份能用的 Qoder 会话（假的，令牌不指向任何真平台）。 */
function qoderSession(id: string, region = "global") {
  return {
    schemaVersion: 1,
    region,
    clientId: "test-client",
    accessToken: `dt-test-access-token-${id}`,
    refreshToken: `drt-test-refresh-token-${id}`,
    userId: "00000000-0000-0000-0000-000000000000",
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    machineId: "00000000-0000-4000-8000-000000000000",
    machineToken: "test-machine-token",
    machineType: "test-machine-type",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

/** 平台在面板上的那一条。 */
/** 平台在面板上的那一条。 */
async function upstreamOf(id: string): Promise<UpstreamRow> {
  // 进程内直调：没有 HTTP 上下文可给；列表字段在流式答复里可缺省。
  const response = await adminService.listUpstreams!(create(ListUpstreamsRequestSchema, {}), noContext);
  const found = (response.upstreams ?? []).find((u) => u.id === id);
  if (!found) throw new Error(`面板上没有这个上游：${id}`);
  return found;
}

/** 平台名下某个账号在面板上的那一条。 */
function accountOf(upstream: UpstreamRow, accountId: string): AccountRow {
  const found = (upstream.accounts ?? []).find((a) => a.id === accountId);
  if (!found) throw new Error(`面板上没有这个账号：${accountId}`);
  return found;
}

/* ------------------------------------------------------------------ *
 * 账号：qoder（全球区）一个，qoder-cn 两个
 * ------------------------------------------------------------------ */

const first = addAccount({ platform: "qoder" });
check("账号加得进去", first.ok === true && !!first.id, JSON.stringify(first));
const firstId = first.id!;
setSecret(`session:provider:${firstId}`, "session", qoderSession(firstId));

const cnOne = addAccount({ platform: "qoder-cn" });
const cnTwo = addAccount({ platform: "qoder-cn" });
check("两个账号加得进去", !!cnOne.id && !!cnTwo.id, `${cnOne.id} / ${cnTwo.id}`);
setSecret(`session:provider:${cnOne.id!}`, "session", qoderSession(cnOne.id!, "cn"));
setSecret(`session:provider:${cnTwo.id!}`, "session", qoderSession(cnTwo.id!, "cn"));

// 一个目标指向 qoder：用来验模型层的 blocker 与机器词。
savePublishedModel({
  id: "cooldown-target",
  displayName: "cooldown-target",
  enabled: true,
  strategy: "single",
  // 面板发来的模型必带 effort 选项；这里不验它，给空表。
  effortOptions: [],
  targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 10, enabled: true }],
});

console.log("");
console.log("正常账号：没有冷却");

{
  const upstream = await upstreamOf("qoder");
  check("状态是就绪", upstream.state === UpstreamState.READY, String(upstream.state));
  check("没有冷却时刻", upstream.cooldownUntilMs === 0n, String(upstream.cooldownUntilMs));
  check("没有冷却理由", upstream.cooldownReason === "", upstream.cooldownReason);
  check("没有恢复时间", upstream.recoversAtMs === 0n, String(upstream.recoversAtMs));
  check("没有冷却的账号", upstream.coolingAccounts === 0, String(upstream.coolingAccounts));
  const account = accountOf(upstream, firstId);
  check("账号也没有冷却时刻", account.cooldownUntilMs === 0n, String(account.cooldownUntilMs));
}

console.log("");
console.log("冷却中：面板看得见");

{
  const until = now + 5 * 60_000;
  setCooldown(firstId, until, "rate-limit");
  const upstream = await upstreamOf("qoder");
  check("状态是冷却", upstream.state === UpstreamState.COOLING, String(upstream.state));
  check("冷却时刻是那个时刻", upstream.cooldownUntilMs === BigInt(until), String(upstream.cooldownUntilMs));
  check("理由是平台给的说法", upstream.cooldownReason === "rate-limit", upstream.cooldownReason);
  check("恢复时间就是冷却结束", upstream.recoversAtMs === BigInt(until), String(upstream.recoversAtMs));
  check("一个账号开着、一个在冷却", upstream.enabledAccounts === 1 && upstream.coolingAccounts === 1, `${upstream.enabledAccounts}/${upstream.coolingAccounts}`);
  const cooledTarget = publishedModels().find((m) => m.id === "cooldown-target")?.targets?.[0];
  check("目标的 blocker → COOLING，机器词跟着平台", cooledTarget?.blocker === TargetBlocker.COOLING && cooledTarget?.blockerReason === "rate-limit", `${cooledTarget?.blocker} / ${cooledTarget?.blockerReason}`);
  const account = accountOf(upstream, firstId);
  check("账号那一行也带冷却时刻", account.cooldownUntilMs === BigInt(until), String(account.cooldownUntilMs));
  check("账号那一行也带理由", account.cooldownReason === "rate-limit", account.cooldownReason);
}

console.log("");
console.log("额度用尽 + 冷却：额度优先");

{
  // 快照说额度用尽了（Qoder 的平台自己的标记）。
  putHealthSnapshot({ qoder: { [firstId]: { credits: { quotaExceeded: true } } } });
  const upstream = await upstreamOf("qoder");
  check("状态是额度用尽", upstream.state === UpstreamState.OUT_OF_CREDITS, String(upstream.state));
  check("冷却时刻仍然填着", upstream.cooldownUntilMs === BigInt(now + 5 * 60_000), String(upstream.cooldownUntilMs));
  check("冷却理由仍然填着", upstream.cooldownReason === "rate-limit", upstream.cooldownReason);
  check("额度用尽的账号数是 1", upstream.exhaustedAccounts === 1, String(upstream.exhaustedAccounts));
  const spentTarget = publishedModels().find((m) => m.id === "cooldown-target")?.targets?.[0];
  check("目标的 blocker → OUT_OF_CREDITS，机器词跟着平台", spentTarget?.blocker === TargetBlocker.OUT_OF_CREDITS && spentTarget?.blockerReason === "rate-limit", `${spentTarget?.blocker} / ${spentTarget?.blockerReason}`);
  // 快照清掉，后面的判据回到「额度充足」。
  putHealthSnapshot({});
}

console.log("");
console.log("冷却已过期：回到就绪");

{
  clearCooldown(firstId);
  // 一行冷却还在，但已经过期 —— 判定是惰性的：比时间就行。
  setCooldown(firstId, now - 60_000, "rate-limit");
  const upstream = await upstreamOf("qoder");
  check("状态回到就绪", upstream.state === UpstreamState.READY, String(upstream.state));
  check("没有冷却时刻", upstream.cooldownUntilMs === 0n, String(upstream.cooldownUntilMs));
  check("没有冷却的账号", upstream.coolingAccounts === 0, String(upstream.coolingAccounts));
  clearCooldown(firstId);
}

console.log("");
console.log("两个账号只有一个在冷却：平台还是就绪，账号看得出是谁");

{
  const until = now + 3 * 60_000;
  setCooldown(cnTwo.id!, until, "connection");
  const upstream = await upstreamOf("qoder-cn");
  check("平台还是就绪", upstream.state === UpstreamState.READY, String(upstream.state));
  check("平台带着冷却时刻", upstream.cooldownUntilMs === BigInt(until), String(upstream.cooldownUntilMs));
  check("平台带着冷却理由", upstream.cooldownReason === "connection", upstream.cooldownReason);
  const cooling = accountOf(upstream, cnTwo.id!);
  const fine = accountOf(upstream, cnOne.id!);
  check("在冷却的那个账号带冷却时刻", cooling.cooldownUntilMs === BigInt(until), String(cooling.cooldownUntilMs));
  check("在冷却的那个账号带理由", cooling.cooldownReason === "connection", cooling.cooldownReason);
  check("没在冷却的账号没有冷却时刻", fine.cooldownUntilMs === 0n, String(fine.cooldownUntilMs));
  clearCooldown(cnTwo.id!);
}

console.log("");
console.log("平台还能接：一个账号冷却、另一个正常");

{
  const until = now + 7 * 60_000;
  setCooldown(cnOne.id!, until, "connection");
  const upstream = await upstreamOf("qoder-cn");
  check("平台还是就绪", upstream.state === UpstreamState.READY, String(upstream.state));
  check("两个账号开着一个在冷却", upstream.enabledAccounts === 2 && upstream.coolingAccounts === 1, `${upstream.enabledAccounts}/${upstream.coolingAccounts}`);
  check("平台还能接，恢复时刻是 0", upstream.recoversAtMs === 0n, String(upstream.recoversAtMs));
  check("冷却时刻还是那个", upstream.cooldownUntilMs === BigInt(until), String(upstream.cooldownUntilMs));
  clearCooldown(cnOne.id!);
}

console.log("");
console.log("额度用尽：平台自己说得出什么时候回来");

{
  clearCooldown(firstId);
  const resetsAtMs = now + 45 * 60_000;
  putHealthSnapshot({
    qoder: { [firstId]: { credits: { quotaExceeded: true, resetsAt: new Date(resetsAtMs).toISOString() } } },
  });
  const upstream = await upstreamOf("qoder");
  check("状态是额度用尽", upstream.state === UpstreamState.OUT_OF_CREDITS, String(upstream.state));
  check("恢复时间就是平台说的那个", upstream.recoversAtMs === BigInt(resetsAtMs), String(upstream.recoversAtMs));
  check("额度窗口结束时刻就是平台说的那个", upstream.creditsRecoverAtMs === BigInt(resetsAtMs), String(upstream.creditsRecoverAtMs));
}

console.log("");
console.log("额度用尽：平台说不出来的时候就说不知道");

// 账号在下面那一段里建，编号要留给后面几段用。
let wbId = "";

{
  const wb = addAccount({ platform: "workbuddy-cn" });
  wbId = wb.id!;
  setSecret(`session:provider:${wbId}`, "session", {
    accessToken: "wb-test-token",
    refreshToken: "wb-test-refresh",
    uid: "test-user",
    nickname: "tester",
    domain: "127.0.0.1",
    region: "cn",
    generation: 1,
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    loginAtMs: now,
    refreshedAtMs: now,
  });
  // WorkBuddy 的额度按真实积分账本判断（resources.total），不看签到积分。
  putHealthSnapshot({
    workbuddy: {
      [wbId]: {
        credits: { daily: 0 },
        resources: {
          state: "ok",
          at: now,
          value: { total: 0, plan: "体验版", paid: false, groups: [], lots: [] },
        },
      },
    },
  });
  const upstream = await upstreamOf("workbuddy-cn");
  check("状态是额度用尽", upstream.state === UpstreamState.OUT_OF_CREDITS, String(upstream.state));
  check("算不出恢复时间", upstream.recoversAtMs === 0n, String(upstream.recoversAtMs));
  check("额度用尽的账号数是 1、算不出额度窗口结束时刻", upstream.exhaustedAccounts === 1 && upstream.creditsRecoverAtMs === 0n, `${upstream.exhaustedAccounts}/${upstream.creditsRecoverAtMs}`);
}

console.log("");
console.log("额度：签到积分为 0 但账本还有余额，不算用尽");

{
  clearCooldown(wbId);
  putHealthSnapshot({
    workbuddy: {
      [wbId]: {
        credits: { daily: 0 },
        resources: {
          state: "ok",
          at: now,
          value: { total: 1867.97, plan: "体验版", paid: false, groups: [], lots: [] },
        },
      },
    },
  });
  const upstream = await upstreamOf("workbuddy-cn");
  check("还有余额就不是额度用尽", upstream.state !== UpstreamState.OUT_OF_CREDITS, String(upstream.state));
}

console.log("");
console.log("冷却与额度同时存在：恢复时间取早的那个");

{
  const until = now + 10 * 60_000;
  const resetsAtMs = now + 45 * 60_000;
  setCooldown(firstId, until, "quota");
  putHealthSnapshot({
    qoder: { [firstId]: { credits: { quotaExceeded: true, resetsAt: new Date(resetsAtMs).toISOString() } } },
  });
  const upstream = await upstreamOf("qoder");
  check("冷却更早：恢复时间是冷却结束", upstream.recoversAtMs === BigInt(until), String(upstream.recoversAtMs));

  const later = now + 60 * 60_000;
  const soon = now + 5 * 60_000;
  setCooldown(firstId, later, "quota");
  putHealthSnapshot({
    qoder: { [firstId]: { credits: { quotaExceeded: true, resetsAt: new Date(soon).toISOString() } } },
  });
  const again = await upstreamOf("qoder");
  check("额度更早：恢复时间是额度回来的时刻", again.recoversAtMs === BigInt(soon), String(again.recoversAtMs));
  clearCooldown(firstId);
  putHealthSnapshot({});
}

console.log("");
console.log("refused 冷却：事实字段都填对，模型层带机器词");

{
  const until = now + 4 * 60_000;
  setCooldown(firstId, until, "refused");
  const upstream = await upstreamOf("qoder");
  check("状态是 COOLING", upstream.state === UpstreamState.COOLING, String(upstream.state));
  check("机器词是 refused", upstream.cooldownReason === "refused", upstream.cooldownReason);
  check("一个账号开着、一个在冷却", upstream.enabledAccounts === 1 && upstream.coolingAccounts === 1, `${upstream.enabledAccounts}/${upstream.coolingAccounts}`);
  check("冷却时刻是那个时刻", upstream.cooldownUntilMs === BigInt(until), String(upstream.cooldownUntilMs));
  const blockedTarget = publishedModels().find((m) => m.id === "cooldown-target")?.targets?.[0];
  check("目标的 blocker → COOLING，机器词是 refused", blockedTarget?.blocker === TargetBlocker.COOLING && blockedTarget?.blockerReason === "refused", `${blockedTarget?.blocker} / ${blockedTarget?.blockerReason}`);
  clearCooldown(firstId);
}

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
