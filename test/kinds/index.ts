// test/kinds/index.ts — 套餐窗口的视图：视频那一格被无视。
//
//   node --experimental-strip-types test/kinds/index.ts
//
// 离线：不连上游，只有一份手写的套餐快照。
//
// 网关只服务文本模型。平台按窗口报额度（general 管文本、video 管视频），一个
// 账号的文本额度用完时视频窗口往往还是满的。视频窗口要是被算进「这个账号还有
// 额度」，账号就会显示成可用，而文本请求必然被拒。所以视图里只剩 general。
//
// 冷却那一条（「窗口什么时候结束」不取视频窗口的时间）测的是 lib/platform/plan-window.ts，
// 在 test/core/plan-window.ts。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, section, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kinds-index-"));
process.env.FACADE_DATA_DIR = tmp;

const GENERAL_INTERVAL_ENDS = "2026-10-27T08:15:06.384Z";
const GENERAL_WEEKLY_ENDS = "2026-10-31T16:00:24.293Z";
// 视频窗口结束得比文本窗口早 —— 不排掉的话，冷却会取到这个时间。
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

await import("../../lib/kinds/index.ts");
const { tokenPlanView } = await import("../../lib/kinds/index.ts");

section("视图里只剩文本窗口");
{
  const view = tokenPlanView(plan);
  check("只剩 general", view?.windows?.length === 1, JSON.stringify(view));
  check("窗口的名字是 general", view?.windows?.[0]?.label === "general", JSON.stringify(view?.windows?.[0]));
  check("文本窗口的百分比没被改", view?.windows?.[0]?.intervalPercent === 0, JSON.stringify(view?.windows?.[0]));
}

// Close the database before removing its directory: on Windows an open
// file cannot be deleted (EPERM), so the handle has to go first.
/* ------------------------------------------------------------------ *
 * 一类上游支持哪几个策略：kind 自己声明，面板按声明给选项
 * ------------------------------------------------------------------ */

console.log("");
console.log("一类上游支持哪几个策略");

const { policiesOfKind, registerKind } = await import("../../lib/upstream/provider-kinds.ts");
const { adminService } = await import("../../lib/admin/service.ts");
const { create } = await import("@bufbuild/protobuf");
import type { HandlerContext } from "@connectrpc/connect";
const { CredentialState, ListProviderKindsRequestSchema, ProviderPolicy: ContractPolicy } = await import(
  "../../lib/gen/agentfacade/admin/v1/admin_pb.ts"
);

// 厂商那五类退场后，面板的选项表只剩各 kind 自己的声明：迁移后的行上是
// kind=openai，与七牛当年一样是 single,fallback；expiry_first 不在 openai 的
// 声明里（面板选不了），按余额挑账号的那套逻辑由路由自己认这个策略值。
check(
  "openai（迁移后的厂商行）两个",
  policiesOfKind("openai").join(",") === "single,fallback",
  policiesOfKind("openai").join(","),
);
for (const kind of ["minimax", "qoder", "workbuddy", "zcode"]) {
  check(
    `${kind} 收 single 与 fallback`,
    policiesOfKind(kind).join(",") === "single,fallback",
    policiesOfKind(kind).join(","),
  );
}
check(
  "不认识的种类只给单一",
  policiesOfKind("no-such-kind").join(",") === "single",
  policiesOfKind("no-such-kind").join(","),
);

// 注册一种没填 policies 的上游（只在这个进程里）：面板的选项不能因此崩，
// 只能少一个选项。
registerKind({
  kind: "test-kind-no-policies",
  label: "测试种类",
  login: "device",
  // 凭据这一单不在这里验；按会话种类登记，让注册表收得下。
  inferWith: "session",
  baseUrl: () => "https://example.invalid",
  credential: () => ({
    kind: "session",
    status: CredentialState.UNSPECIFIED,
    fingerprint: "",
    expiresAt: 0,
    remainingSec: 0,
    warning: false,
    detail: "",
    generation: 0,
  }),
  models: () => [],
  quotas: () => [],
  outOfCredits: () => false,
  // 凭据形状不归这些测试管：只登记一个空形状的声明（凭据这一单不在这里验）。
  credentials: { title: "", slots: () => [], fields: () => [], write: () => 0 },
});
const kinds = await adminService.listProviderKinds!(
  create(ListProviderKindsRequestSchema, {}),
  {} as HandlerContext,
);
const listed = (kinds.kinds as { kind: string; policies: number[] }[]).find(
  (k) => k.kind === "test-kind-no-policies",
);
check("漏填策略的种类也列得出来", !!listed, JSON.stringify(listed));
check(
  "漏填策略的种类给的是单一",
  listed?.policies.join(",") === String(ContractPolicy.SINGLE),
  listed?.policies.join(","),
);

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
