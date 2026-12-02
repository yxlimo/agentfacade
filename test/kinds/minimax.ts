// test/kinds/minimax.ts — MiniMax 这一类 kind 的额度探测结论。
//
//   node --experimental-strip-types test/kinds/minimax.ts
//
// 离线：上游是本地起的假服务，不发真请求。
//
// 以前这个 kind 把探测失败折成 `null`，于是 401 与「没登录」「5xx」一样
// 变成「额度区空白 + 凭据仍显示已认证」—— 挂了但面板是绿的。现在四态分开：
// ok / unauthorized / failed / missing。
//
// 还要验两件事：凭据视图不报 AUTHENTICATED、非 ok 不摆 0 卡；重登后旧的拒绝
// 自动失效（比结论时刻与会话登录时刻）。

import fs from "node:fs";
import { check, section, finish } from "../shared/harness.ts";
import {
  VENDOR_SPECS,
  startFakeVendorUpstream,
  pointVendorBaseAt,
  makeDataDir,
  type Mode,
} from "../shared/vendor-conclusion.ts";
import type { HealthSnapshot, VendorProbe } from "../../lib/upstream/provider-kinds.ts";

const spec = VENDOR_SPECS.minimax;
const DATA_DIR = makeDataDir("vendor-conclusion-minimax-");
process.env.FACADE_DATA_DIR = DATA_DIR;

const fake = await startFakeVendorUpstream(spec);
pointVendorBaseAt(spec, fake.base);

const { setSecret } = await import("../../lib/store/index.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("minimax");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { CredentialState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

const loginAt = Date.now() - 1000;
const accountId = String(addAccount({ platform: spec.platform }).id);

setSecret(`session:provider:${accountId}`, "session", {
  ...spec.session,
  loginAtMs: loginAt,
  refreshedAtMs: loginAt,
});

await import("../../lib/kinds/index.ts");
const { refreshOneForTest } = await import("../../lib/admin/upstreams.ts");
const { putHealthSnapshot } = await import("../../lib/core/health-cache.ts");

async function snapshotOf(mode: Mode): Promise<HealthSnapshot> {
  fake.setMode(mode);
  const row = provider(accountId)!;
  return await refreshOneForTest(row);
}

function probeOf(snapshot: HealthSnapshot): VendorProbe<unknown> | undefined {
  const entry = (snapshot as unknown as Record<string, Record<string, unknown> | undefined>)[spec.bucket]?.[
    accountId
  ] as Record<string, VendorProbe<unknown>> | undefined;
  return entry?.[spec.probeField];
}

section("minimax：401 / 500 / 正常");
for (const mode of ["unauthorized", "server-error", "ok"] as Mode[]) {
  const probe = probeOf(await snapshotOf(mode));
  const expected = mode === "unauthorized" ? "unauthorized" : mode === "server-error" ? "failed" : "ok";
  check(
    `${mode} → ${expected}`,
    probe?.state === expected,
    JSON.stringify(probe),
  );
}

section("minimax：被拒的凭据视图与额度区");
{
  const snapshot = await snapshotOf("unauthorized");
  putHealthSnapshot(snapshot);
  const k = kindOf(spec.kind)!;
  const row = provider(accountId)!;
  const view = k.credential!(row);
  check(
    "凭据状态不是 AUTHENTICATED",
    view.status !== CredentialState.AUTHENTICATED,
    String(view.status),
  );
  check(
    "凭据说清被拒、要重登",
    /令牌被上游拒绝/.test(String(view.detail)) && /重新登录/.test(String(view.detail)),
    String(view.detail),
  );
  const views = k.quotas!(row, snapshot);
  check(
    "额度区没有把不知道写成 0",
    views.every((v) => !v.credits || v.credits.remaining !== 0 || v.credits.lots.length > 0),
    JSON.stringify(views),
  );
}

section("重新登录后旧的拒绝失效");
{
  const snapshot = await snapshotOf("unauthorized");
  putHealthSnapshot(snapshot);
  const k = kindOf(spec.kind)!;
  const row = provider(accountId)!;
  check(
    `minimax：当前令牌被拒 → 凭据报错`,
    k.credential!(row).status !== CredentialState.AUTHENTICATED,
    String(k.credential!(row).status),
  );
  // 新会话（登录时刻晚于结论）：旧的那次拒绝不该再挂在面板上。
  const key = `session:provider:${accountId}`;
  const raw = (await import("../../lib/store/index.ts")).getSecret<any>(key);
  setSecret(key, "session", { ...raw, loginAtMs: Date.now() + 10_000 });
  check(
    `minimax：重登之后凭据恢复`,
    k.credential!(row).status === CredentialState.AUTHENTICATED ||
      k.credential!(row).status === CredentialState.USABLE,
    String(k.credential!(row).status),
  );
  setSecret(key, "session", { ...raw, loginAtMs: loginAt });
}

fake.close();
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(DATA_DIR, { recursive: true, force: true });

section("文本额度见底就是没钱");
{
  const plan = {
    windows: [
      {
        model: "general",
        intervalPercent: 0,
        weeklyPercent: 70,
        intervalEndsAt: "2026-10-27T08:15:06.384Z",
        weeklyEndsAt: "2026-10-31T16:00:24.293Z",
      },
      {
        model: "video",
        intervalPercent: 100,
        weeklyPercent: 100,
        intervalEndsAt: "2026-10-27T08:05:00.000Z",
        weeklyEndsAt: "2026-11-01T16:00:00.000Z",
      },
    ],
  };
  const account = {
    id: "minimax",
    kind: "minimax",
    alias: "",
    region: "",
    enabled: true,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
  } as any;
  const kind = kindOf("minimax");
  const snapshot = { minimax: { minimax: { balance: 0, tokenPlan: plan, credits: [] } } } as any;
  const outOfCredits = kind?.outOfCredits?.(account, snapshot);
  check("general 0% 就是没额度（视频满着也不算）", outOfCredits === true, String(outOfCredits));

  const textFull = {
    minimax: {
      minimax: {
        balance: 0,
        tokenPlan: { windows: [{ ...plan.windows[0], intervalPercent: 80, weeklyPercent: 70 }] },
        credits: [],
      },
    },
  } as any;
  const textOk = kind?.outOfCredits?.(account, textFull);
  check("general 还有额度就是有", textOk === false, String(textOk));

  const videoOnly = {
    minimax: { minimax: { balance: 0, tokenPlan: { windows: [plan.windows[1]] }, credits: [] } },
  } as any;
  const onlyVideo = kind?.outOfCredits?.(account, videoOnly);
  check("只有视频窗口就不算没钱", onlyVideo === false, String(onlyVideo));
}
finish();
