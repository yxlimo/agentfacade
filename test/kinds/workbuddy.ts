// test/kinds/workbuddy.ts — WorkBuddy 这一类 kind 的额度探测结论。
//
//   node --experimental-strip-types test/kinds/workbuddy.ts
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

const spec = VENDOR_SPECS.workbuddy;
const DATA_DIR = makeDataDir("vendor-conclusion-workbuddy-");
process.env.FACADE_DATA_DIR = DATA_DIR;

const fake = await startFakeVendorUpstream(spec);
pointVendorBaseAt(spec, fake.base);

const { setSecret } = await import("../../lib/store/index.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
ensureSimulatedPlatform("workbuddy-cn");
ensureSimulatedPlatform("workbuddy-global");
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

section("workbuddy：401 / 500 / 正常");
for (const mode of ["unauthorized", "server-error", "ok"] as Mode[]) {
  const probe = probeOf(await snapshotOf(mode));
  const expected = mode === "unauthorized" ? "unauthorized" : mode === "server-error" ? "failed" : "ok";
  check(
    `${mode} → ${expected}`,
    probe?.state === expected,
    JSON.stringify(probe),
  );
}

section("workbuddy：被拒的凭据视图与额度区");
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
    `workbuddy：当前令牌被拒 → 凭据报错`,
    k.credential!(row).status !== CredentialState.AUTHENTICATED,
    String(k.credential!(row).status),
  );
  // 新会话（登录时刻晚于结论）：旧的那次拒绝不该再挂在面板上。
  const key = `session:provider:${accountId}`;
  const raw = (await import("../../lib/store/index.ts")).getSecret<any>(key);
  setSecret(key, "session", { ...raw, loginAtMs: Date.now() + 10_000 });
  check(
    `workbuddy：重登之后凭据恢复`,
    k.credential!(row).status === CredentialState.AUTHENTICATED ||
      k.credential!(row).status === CredentialState.USABLE,
    String(k.credential!(row).status),
  );
  setSecret(key, "session", { ...raw, loginAtMs: loginAt });
}

const SUMMARY = {
  TotalCredits: "1867.97000068",
  SubscriptionPackageName: "体验版",
  IsPaidUser: false,
  CreditGroups: [
    { Kind: "plan_base", Name: "套餐基础积分", CycleTotalCapacity: "500", CycleRemainCapacity: "0", CycleUsedCapacity: "500", TotalCount: 1 },
    { Kind: "plan_bonus", Name: "套餐赠送积分", CycleTotalCapacity: "0", CycleRemainCapacity: "0", CycleUsedCapacity: "0", TotalCount: 0 },
    { Kind: "addon", Name: "购买积分", CycleTotalCapacity: "0", CycleRemainCapacity: "0", CycleUsedCapacity: "0", TotalCount: 0 },
    { Kind: "benefit", Name: "平台奖励积分", CycleTotalCapacity: "3522", CycleRemainCapacity: "1867.97000068", CycleUsedCapacity: "1654.02999932", TotalCount: 27 },
  ],
  Packages: [{ PackageCode: "TCACA_code_007_nzdH5h4Nl0", CycleTotalCapacity: "1972", CycleRemainCapacity: "1817.97000068", TotalCount: 25 }],
};

const PACKAGES = {
  TotalCount: 28,
  Accounts: [
    {
      ResourceId: "codebuddy-k8b012gcvqr17rj",
      PackageName: "CodeBuddy个人版拉新权益包",
      CapacityUnit: "credits",
      CapacityType: 1,
      CycleCapacitySize: 1500,
      CycleCapacityRemain: 0,
      CycleCapacityUsed: 1500,
      ExpiredTime: "2026-10-28 14:31:15",
      CycleEndTime: "2026-11-21 09:21:57",
      Status: 3,
      CreateTime: 1792545719000,
    },
    {
      ResourceId: "codebuddy-aa11bb22cc33dd44",
      PackageName: "CodeBuddy个人版加购包",
      CapacityUnit: "credits",
      CapacityType: 1,
      CycleCapacitySize: 200,
      CycleCapacityRemain: 200,
      CycleCapacityUsed: 0,
      ExpiredTime: "2026-12-31 23:59:59",
      CycleEndTime: "2026-12-31 23:59:59",
      Status: 0,
      CreateTime: 1792545719000,
    },
  ],
};
  const { platformOf } = await import("../../lib/platform/platforms.ts");
console.log("");
console.log("the panel's numbers");
{
  const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
  const kind = kindOf("workbuddy");
  const row = { id: "workbuddy-cn", kind: "workbuddy", region: "cn", enabled: true } as any;

  // 账本读不到：面板上就没有额度，不许编一条签到批次出来。
  const without = kind?.quotas?.(row, { workbuddy: { "workbuddy-cn": { credits: { daily: 100, streakDays: 3 } } } } as any) ?? [];
  check("账本读不到时是空的", without.length === 0, JSON.stringify(without));

  const { parseWorkBuddyResources } = await import("../../lib/workbuddy/resources.ts");
  const resources = parseWorkBuddyResources(SUMMARY, PACKAGES);
  // 快照里存的是结论，不是裸账本：账本读到了就是 ok。
  const okResources = { state: "ok" as const, at: Date.now(), value: resources };
  const with_ = kind?.quotas?.(row, { workbuddy: { "workbuddy-cn": { credits: null, resources: okResources } } } as any) ?? [];
  check("账本在时有一条额度", with_.length === 1, String(with_.length));
  const credits = with_[0]?.credits;
  check("剩余是平台的总积分", credits?.remaining === Number("1867.97000068"), String(credits?.remaining));
  check("总量原样给", credits?.total === Number("1867.97000068"), String(credits?.total));
  check("用掉的是各分组的和", credits?.used === 500 + 1654.02999932, String(credits?.used));
  check("批次是平台的那些", credits?.lots?.length === 2, String(credits?.lots?.length));
  check(
    "批次的来源是平台给的名字",
    credits?.lots?.[0]?.sourceLabel === "CodeBuddy个人版拉新权益包",
    String(credits?.lots?.[0]?.sourceLabel),
  );
  check(
    "批次的状态是有效还是已失效",
    credits?.lots?.[0]?.status === "已失效" && credits?.lots?.[1]?.status === "有效",
    `${credits?.lots?.[0]?.status}/${credits?.lots?.[1]?.status}`,
  );
  check(
    "摘要里有套餐名和各组",
    String(credits?.note).startsWith("套餐：体验版") && String(credits?.note).includes("套餐基础积分"),
    String(credits?.note),
  );
  console.log(`  note: ${credits?.note}`);
}

  // The base URL follows the account row, not a constant.
  const kind = kindOf("workbuddy");
  const asGlobal = kind?.baseUrl({ id: "workbuddy-global", region: "global" } as any);
  const asCn = kind?.baseUrl({ id: "workbuddy-cn", region: "cn" } as any);
  check("the base URL follows the row: international", asGlobal === "https://www.workbuddy.ai", String(asGlobal));
  check("the base URL follows the row: China", asCn === "https://www.workbuddy.cn", String(asCn));
  check("the international platform is a row of its own", platformOf("workbuddy-global")?.region === "global", JSON.stringify(platformOf("workbuddy-global")));
  check("the China platform is still China", platformOf("workbuddy-cn")?.region === "cn", JSON.stringify(platformOf("workbuddy-cn")));

// 面板的「试一下」经由 admin 层问这一家（lib/admin/accounts/credential.ts）。模块上
// 没有这一位时它会退化成「这个账号不支持测试凭据」，所以这一条钉的是那根接线，
// 不只是模块对象上有没有这个键。
fake.setMode("ok");
const { testCredential } = await import("../../lib/admin/accounts/credential.ts");
section("workbuddy：面板的「试一下」问的是这一家");
const tested = await testCredential(`session:provider:${accountId}`);
check("试一下：读到了签到状态（不是「不支持测试凭据」）", tested.ok && tested.message.includes("已签到"), JSON.stringify(tested));
fake.close();
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(DATA_DIR, { recursive: true, force: true });

finish();
