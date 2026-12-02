// test/admin/policy.ts — 生效策略在面板上的样子（lib/admin/policy.ts）。
//
//   node --experimental-strip-types test/admin/policy.ts
//
// 离线：只算字符串与枚举，不碰数据库，不问任何上游。
//
// 这里查的是策略值与契约枚举之间的翻译：
//
//   1. 库里存的策略（single / fallback / expiry_first）能翻成契约里的枚举
//   2. 契约里的枚举能翻回来；UNSPECIFIED 与不认识的数字翻不回来（null）
//   3. 填错时给的中文说清了三个值
//   4. 不被某一类上游支持的策略，拒收的话是中文，说了是哪个平台、哪个策略
//
// 「哪一类上游支持哪几个策略」不在这里：那是种类的属性，登记在
// lib/upstream/provider-kinds.ts。

import "../shared/data-dir-setup.ts";
import { check, finish } from "../shared/harness.ts";

const { policyEnum, policyErrorText, policyFromEnum, unsupportedPolicyText } = await import(
  "../../lib/admin/policy.ts"
);
const { ProviderPolicy: ContractPolicy } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

console.log("");
console.log("契约里的枚举");

check("single ↔ SINGLE", policyEnum("single") === ContractPolicy.SINGLE);
check("fallback ↔ FALLBACK", policyEnum("fallback") === ContractPolicy.FALLBACK);
check("expiry_first ↔ EXPIRY_FIRST", policyEnum("expiry_first") === ContractPolicy.EXPIRY_FIRST);
check("SINGLE → single", policyFromEnum(ContractPolicy.SINGLE) === "single");
check("FALLBACK → fallback", policyFromEnum(ContractPolicy.FALLBACK) === "fallback");
check("expiry_first → expiry_first", policyFromEnum(ContractPolicy.EXPIRY_FIRST) === "expiry_first");
check("UNSPECIFIED 不认", policyFromEnum(ContractPolicy.UNSPECIFIED) === null);
check("不认识的数字不认", policyFromEnum(7) === null);
const errorText = policyErrorText(0);
check(
  "错的话是中文，说了三个值",
  errorText.includes("单一") && errorText.includes("降级") && errorText.includes("余额到期优先"),
  errorText,
);

console.log("");
console.log("不被支持的策略");

// 余额到期优先不在 openai 的声明里，拿它当「不支持」的样本。
const unsupportedText = unsupportedPolicyText("tokenrhythm", "expiry_first", ["single", "fallback"]);
check(
  "拒收的话是中文",
  unsupportedText.includes("tokenrhythm") &&
    unsupportedText.includes("余额到期优先") &&
    unsupportedText.includes("single"),
  unsupportedText,
);

finish();
