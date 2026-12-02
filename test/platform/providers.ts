// test/platform/providers.ts — 账号行（lib/platform/providers.ts）：id 怎么来、挂在哪。
//
//   node --experimental-strip-types test/platform/providers.ts
//
// 离线：临时数据目录，不发请求，不碰真凭据。
//
// 被测的是 lib/platform/providers.ts 的 addAccount() 与 provider()：账号 id 是
// 一个独立的自增数，不派生自平台；账号跟平台的关联只靠 provider.platform 那一列。
// 平台行本身归 lib/platform/open-platforms.ts 管，这里先造两行当前提。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "providers-"));
process.env.FACADE_DATA_DIR = tmp;

const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");

/* ------------------------------------------------------------------ *
 * 前提：两个平台行
 * ------------------------------------------------------------------ */

section("前提");

// 模拟客户端那一族的行：id 与 kind 由预置定死，地址留空。
createOpenPlatform({ id: "qoder", label: "Qoder（全球区）", baseUrl: "", kind: "qoder" });
// 用户自己建的那一行。
createOpenPlatform({ id: "zephyr", label: "Zephyr", baseUrl: "https://zephyr.test/v1" });

/* ------------------------------------------------------------------ *
 * 账号数与策略的边界：账号是 provider 表的行，策略在平台那一层
 * ------------------------------------------------------------------ */

const { accountsOfPlatform, listProviders } = await import("../../lib/platform/providers.ts");
const { platformPolicy } = await import("../../lib/platform/platforms.ts");
const { upstreamAccountCount } = await import("../../lib/admin/upstreams.ts");
const { adminService } = await import("../../lib/admin/service.ts");
const { setSecret } = await import("../../lib/store/index.ts");
const { tokenRhythmCredentialSecretId } = await import("../../lib/tokenrhythm/accounts.ts");
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
const { create } = await import("@bufbuild/protobuf");
import type { UnknownEnum } from "@bufbuild/protobuf";
import type { HandlerContext } from "@connectrpc/connect";
const {
  ProviderPolicy: ContractPolicy,
  SetPlatformPolicyRequestSchema,
  UpdateProviderRequestSchema,
} = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

/** 契约里的策略枚举值。 */
type ContractPolicyValue = (typeof ContractPolicy)[keyof typeof ContractPolicy] | UnknownEnum;

/** 进程内直调，没有 HTTP 上下文可给。 */
const noContext = {} as HandlerContext;

/** 打管理服务的方法（不经 HTTP）。 */
async function setPolicy(platform: string, policy: ContractPolicyValue) {
  return adminService.setPlatformPolicy!(
    create(SetPlatformPolicyRequestSchema, { platform, policy }),
    noContext,
  );
}

console.log("");
console.log("没有账号的新库");

// 启动不再插行：新部署后面板上一个账号都没有。
check("新库里一个账号都没有", listProviders().length === 0, String(listProviders().length));
check("没有账号的平台策略是 single", platformPolicy("qoder") === "single", platformPolicy("qoder"));

console.log("");
console.log("UpdateProvider 不再碰策略");

// 中转站那一行：策略的读与写归平台那一层，这里要有一行厂商平台可用。
insertVendorPlatform("tokenrhythm");

// 策略有自己的方法了：改别名与开关不该动到它。
const qoderAccount = addAccount({ platform: "qoder" });
check("账号加得进去", qoderAccount.ok === true && !!qoderAccount.id, JSON.stringify(qoderAccount));
await setPolicy("tokenrhythm", ContractPolicy.FALLBACK);
const aliasOnly = await adminService.updateProvider!(
  create(UpdateProviderRequestSchema, { id: qoderAccount.id!, alias: "Qoder 主账号" }),
  noContext,
);
check("只改别名是改得掉的", aliasOnly.ok === true, JSON.stringify(aliasOnly));
check("只改别名不动平台策略", platformPolicy("tokenrhythm") === "fallback", platformPolicy("tokenrhythm"));
await setPolicy("tokenrhythm", ContractPolicy.SINGLE);

console.log("");
console.log("账号数");

// 账号是 provider 表的行：一个平台加两个账号就是两行。
check("Qoder 现在有一个账号", upstreamAccountCount("qoder") === 1, String(upstreamAccountCount("qoder")));
addAccount({ platform: "qoder", alias: "第二个 Qoder" });
check("加第二个就是两个", upstreamAccountCount("qoder") === 2, String(upstreamAccountCount("qoder")));
check(
  "账号按创建先后排",
  accountsOfPlatform("qoder").map((r) => r.alias).join(",") === "Qoder 主账号,第二个 Qoder",
  accountsOfPlatform("qoder").map((r) => r.alias).join(","),
);
check("没有账号的平台是 0", upstreamAccountCount("zcode") === 0, String(upstreamAccountCount("zcode")));
check("不认识的平台是 0", upstreamAccountCount("no-such-platform") === 0, String(upstreamAccountCount("no-such-platform")));

// 中转站也一样：一个租户一个账号行，凭据挂在账号行上。
const trOne = addAccount({ platform: "tokenrhythm", alias: "中转站一号" });
const trTwo = addAccount({ platform: "tokenrhythm", alias: "中转站二号" });
check("中转站两个账号", upstreamAccountCount("tokenrhythm") === 2, String(upstreamAccountCount("tokenrhythm")));
setSecret(tokenRhythmCredentialSecretId(trOne.id!), "account", {
  account: "one@example.com",
  password: "pw-one",
  apiKey: "sk-tr-one",
});
check(
  "凭据挂在账号行上",
  accountsOfPlatform("tokenrhythm").length === 2 &&
    provider(trOne.id!)?.id === trOne.id &&
    provider(trTwo.id!)?.id === trTwo.id,
  `${trOne.id},${trTwo.id}`,
);

/* ------------------------------------------------------------------ *
 * 账号 id 是一个独立的自增数
 * ------------------------------------------------------------------ */

section("账号 id 与平台 id 相互独立");

const qoderFirst = addAccount({ platform: "qoder" });
const qoderSecond = addAccount({ platform: "qoder" });
check(
  "同一平台的两个账号 id 不同，都是自增数",
  Boolean(qoderFirst.id && qoderSecond.id) &&
    qoderFirst.id !== qoderSecond.id &&
    /^\d+$/.test(qoderFirst.id!) &&
    /^\d+$/.test(qoderSecond.id!),
  JSON.stringify([qoderFirst.id, qoderSecond.id]),
);
check(
  "两个账号都挂在 qoder 上",
  provider(qoderFirst.id!)?.platform === "qoder" && provider(qoderSecond.id!)?.platform === "qoder",
  JSON.stringify([provider(qoderFirst.id!)?.platform, provider(qoderSecond.id!)?.platform]),
);
check(
  "账号 id 里没有平台的名字",
  [qoderFirst.id!, qoderSecond.id!].every((id) => !id.includes("qoder")),
  JSON.stringify([qoderFirst.id, qoderSecond.id]),
);

/* ------------------------------------------------------------------ *
 * 平台表的 id 跟账号表不相干
 * ------------------------------------------------------------------ */

section("开放平台名下的账号");

const zephyrAccount = addAccount({ platform: "zephyr" });
check(
  "新平台下的账号 id 也是自增数，不接平台 id",
  Boolean(zephyrAccount.id) && /^\d+$/.test(zephyrAccount.id!) && zephyrAccount.id !== "zephyr",
  String(zephyrAccount.id),
);
check(
  "账号挂在它自己的平台上",
  provider(zephyrAccount.id!)?.platform === "zephyr",
  String(provider(zephyrAccount.id!)?.platform),
);

/* ------------------------------------------------------------------ *
 * 删平台之后，账号行跟着没了
 * ------------------------------------------------------------------ */

console.log("");
console.log("删平台之后账号也没了");

const { store } = await import("../../lib/store/index.ts");
createOpenPlatform({ id: "residue-demo", label: "Residue Demo", baseUrl: "https://api.residue.test/v1" });
addAccount({ platform: "residue-demo" });
await (adminService as any).deletePlatform({ id: "residue-demo" }, {});
const residueProviders = Number(
  (store().prepare("SELECT COUNT(*) AS n FROM provider WHERE platform = ?").get("residue-demo") as
    | { n?: number }
    | undefined)?.n ?? 0,
);
check("账号没了", residueProviders === 0, String(residueProviders));

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
