// test/platform/platforms.ts — 平台这一层（lib/platform/platforms.ts）：表里的行怎么被看见。
//
//   node --experimental-strip-types test/platform/platforms.ts
//
// 离线：临时数据目录，不发请求，不碰真凭据。
//
// 被测的是 lib/platform/platforms.ts 的入口：allPlatforms() 与 platformOfAny()（平台
// 怎么被看见），以及策略那一对（setPlatformPolicy() / forgetPlatformPolicy()）。
// 表里的行从哪来（建、删）归 lib/platform/open-platforms.ts 管，这里只问「这一层
// 怎么看它们」：列出来的对不对、查得到的对不对、删了之后还在不在。
//
// 归位说明：策略那两条断言原来在「删平台之后不留东西」那一节里 —— 那一节的主体是
// 删平台（lib/admin/service.ts），归那个域；
// 策略本身的主体是这一层，按主体挪到这里。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "platforms-"));
process.env.FACADE_DATA_DIR = tmp;

const {
  allPlatforms,
  forgetPlatformPolicy,
  platformOfAny,
  platformPolicies,
  platformPolicy,
  setPlatformPolicy,
} = await import("../../lib/platform/platforms.ts");
const { createOpenPlatform, deleteOpenPlatform, listOpenPlatforms } = await import(
  "../../lib/platform/open-platforms.ts"
);
const { SIMULATED_CLIENTS } = await import("../../lib/upstream/platform-catalog.ts");
const { store } = await import("../../lib/store/index.ts");
const { platformOf } = await import("../../lib/platform/platforms.ts");

/** 目录里没藏起来的模拟客户端：面板上能建的那些。 */
const SEEDED = SIMULATED_CLIENTS.filter((c) => !c.hidden);

/** 平台列表应该有几条：就是表里的行数（代码里的模板名单已清空）。 */
function expectedPlatformCount(): number {
  return listOpenPlatforms().length;
}

/* ------------------------------------------------------------------ *
 * 空库
 * ------------------------------------------------------------------ */

section("空库");

check(
  "空平台列表的查询不报错（读得回空数组）",
  Array.isArray(allPlatforms()) && allPlatforms().length === 0,
  JSON.stringify(allPlatforms().map((p) => p.id)),
);

/* ------------------------------------------------------------------ *
 * 模拟客户端那一族：面板建出来的行，这一层也认得
 * ------------------------------------------------------------------ */

section("模拟客户端那一族");

for (const client of SEEDED) {
  createOpenPlatform({ id: client.id, label: client.label, baseUrl: "", kind: client.kind });
}

for (const client of SEEDED) {
  check(
    `${client.id} 在平台列表里的 kind 也是它`,
    platformOfAny(client.id)?.kind === client.kind,
    String(platformOfAny(client.id)?.kind),
  );
}

/* ------------------------------------------------------------------ *
 * 用户自己建的那一行
 * ------------------------------------------------------------------ */

section("用户自己建的那一行");

const countBeforeCreate = allPlatforms().length;
createOpenPlatform({
  id: "acme",
  label: "Acme",
  baseUrl: "https://api.acme.test/v1",
});
check(
  "平台列表多了一条",
  allPlatforms().length === countBeforeCreate + 1,
  `${allPlatforms().length} vs ${countBeforeCreate}`,
);
check("查得到这个平台", platformOfAny("acme")?.id === "acme", JSON.stringify(platformOfAny("acme")));
check(
  "开放平台的 kind 是 openai",
  platformOfAny("acme")?.kind === "openai",
  String(platformOfAny("acme")?.kind),
);
check("开放平台没有区域", platformOfAny("acme")?.region === "", JSON.stringify(platformOfAny("acme")?.region));

/* ------------------------------------------------------------------ *
 * 列表跟数据源对得上
 * ------------------------------------------------------------------ */

section("列表跟数据源对得上");

check(
  "平台列表跟数据源对得上",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);

/* ------------------------------------------------------------------ *
 * 另一种方言：kind 照行上那一格
 * ------------------------------------------------------------------ */

section("另一种方言");

createOpenPlatform({
  id: "kinds-demo",
  label: "Kinds Demo",
  baseUrl: "https://kinds.test/v1",
  kind: "anthropic",
});
check(
  "平台列表里报的也是它",
  platformOfAny("kinds-demo")?.kind === "anthropic",
  String(platformOfAny("kinds-demo")?.kind),
);

/* ------------------------------------------------------------------ *
 * 删掉以后：这一层也看不到了
 * ------------------------------------------------------------------ */

section("删掉以后");

deleteOpenPlatform("acme");
check(
  "平台列表回到基线",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);
check("查不到了", platformOfAny("acme") === null, JSON.stringify(platformOfAny("acme")));

/* ------------------------------------------------------------------ *
 * 目录坏掉的那一行：照样列得出来
 * ------------------------------------------------------------------ */

section("目录坏掉的那一行");

createOpenPlatform({ id: "broken", label: "坏目录", baseUrl: "https://broken.test/v1" });
check(
  "平台列表照旧",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);

deleteOpenPlatform("broken");
check(
  "清干净了，平台列表回到基线",
  allPlatforms().length === expectedPlatformCount(),
  `${allPlatforms().length} vs ${expectedPlatformCount()}`,
);
/* ------------------------------------------------------------------ *
 * 平台策略：这一层的另一个入口
 * ------------------------------------------------------------------ */

section("平台策略");

// 策略是平台的事：它说的是「这个平台下的几个账号怎么选」，写在 platform_policy
// 那张表里，按平台 id 记着。
createOpenPlatform({ id: "policy-demo", label: "Policy Demo", baseUrl: "https://api.policy.test/v1" });

/** 这个平台名下有没有策略那一行。 */
function policyOf(platformId: string): number {
  return Number(
    (store().prepare("SELECT COUNT(*) AS n FROM platform_policy WHERE platform = ?").get(platformId) as any)?.n ??
      0,
  );
}

const policy = setPlatformPolicy("policy-demo", "fallback");
check("平台策略写得进去", policy.ok === true, policy.message);
check("策略那一行在", policyOf("policy-demo") === 1, String(policyOf("policy-demo")));
// 平台没了，那一行就是一根没人认的指针：同一个 id 建回来时不该凭空继承旧策略。
forgetPlatformPolicy("policy-demo");
deleteOpenPlatform("policy-demo");

const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
const { adminService } = await import("../../lib/admin/service.ts");
import type { UnknownEnum } from "@bufbuild/protobuf";
import type { HandlerContext } from "@connectrpc/connect";
const { create } = await import("@bufbuild/protobuf");
const { ProviderPolicy: ContractPolicy, SetPlatformPolicyRequestSchema } = await import(
  "../../lib/gen/agentfacade/admin/v1/admin_pb.ts"
);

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

/* ------------------------------------------------------------------ *
 * 策略的读与写：面板改策略，策略存回平台那一行
 * ------------------------------------------------------------------ */

console.log("");
console.log("策略的读与写");

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
insertVendorPlatform("tokenrhythm");
insertVendorPlatform("qiniu");
insertVendorPlatform("sensenova");
insertVendorPlatform("intern-ai");
// Simulated clients are no longer seeded at startup: create the rows this test uses.
for (const id of ["qoder", "minimax", "workbuddy-cn"]) ensureSimulatedPlatform(id);

check("写得进去", setPlatformPolicy("qoder", "single").ok === true);
// 每个平台都收降级：读回来也得是 fallback。（厂商 kind 退场后，迁移后的行上是
// kind=openai，声明的是 single 与 fallback；expiry_first 的挑选逻辑还在路由里，
// 但面板的选项表由 kind 声明说。）
const fallbackOnQoder = setPlatformPolicy("qoder", "fallback");
check("Qoder 收降级", fallbackOnQoder.ok === true, JSON.stringify(fallbackOnQoder));
check("Qoder 读回来是 fallback", platformPolicy("qoder") === "fallback", platformPolicy("qoder"));
const qoderBackToSingle = setPlatformPolicy("qoder", "single");
check(
  "Qoder 能设回 single",
  qoderBackToSingle.ok === true && platformPolicy("qoder") === "single",
  JSON.stringify(qoderBackToSingle),
);

const written = setPlatformPolicy("tokenrhythm", "fallback");
check("中转站的策略写得进去", written.ok === true, JSON.stringify(written));
check("读回来是 fallback", platformPolicy("tokenrhythm") === "fallback", platformPolicy("tokenrhythm"));

const bad = setPlatformPolicy("tokenrhythm", "nope" as never);
check("不认识的策略不收", bad.ok === false, JSON.stringify(bad));
check(
  "错的话说了只认哪几个",
  bad.message.includes("single") &&
    bad.message.includes("fallback") &&
    bad.message.includes("expiry_first"),
  bad.message,
);
check("原来的策略没被动", platformPolicy("tokenrhythm") === "fallback", platformPolicy("tokenrhythm"));

const unknownPlatform = setPlatformPolicy("no-such-platform", "single");
check("没有这个平台就不改", unknownPlatform.ok === false, JSON.stringify(unknownPlatform));

const back = setPlatformPolicy("tokenrhythm", "single");
check("改回 single", back.ok === true && platformPolicy("tokenrhythm") === "single");

/* ------------------------------------------------------------------ *
 * SetPlatformPolicy：面板那五个方法里管策略的那一个
 * ------------------------------------------------------------------ */

console.log("");
console.log("SetPlatformPolicy");

// 白名单只有一处（lib/platform/platforms.ts 的 platformPolicies），任何已知平台都是
// 这三个策略。
for (const platform of ["qoder", "tokenrhythm", "qiniu"]) {
  check(
    `${platform} 的策略白名单是单一、降级、余额到期优先`,
    platformPolicies(platform).join(",") === "single,fallback,expiry_first",
    platformPolicies(platform).join(","),
  );
}

const trFallback = await setPolicy("tokenrhythm", ContractPolicy.FALLBACK);
check("中转站能设降级", trFallback.ok === true, JSON.stringify(trFallback));
check("设完就是降级", platformPolicy("tokenrhythm") === "fallback", platformPolicy("tokenrhythm"));

// 余额到期优先是通用策略：白名单只在 lib/platform/platforms.ts 一处决定，任何已知
// 平台都能选它（选不选是平台自己的事，不是 kind 决定的）。
const trExpiry = await setPolicy("tokenrhythm", ContractPolicy.EXPIRY_FIRST);
check("中转站收余额到期优先", trExpiry.ok === true, JSON.stringify(trExpiry));
check(
  "中转站读回来是 expiry_first",
  platformPolicy("tokenrhythm") === "expiry_first",
  platformPolicy("tokenrhythm"),
);

const trSingle = await setPolicy("tokenrhythm", ContractPolicy.SINGLE);
check("中转站能设回单一", trSingle.ok === true && platformPolicy("tokenrhythm") === "single");

const apiFallback = await setPolicy("qiniu", ContractPolicy.FALLBACK);
check("七牛云能设降级", apiFallback.ok === true, JSON.stringify(apiFallback));
const apiExpiry = await setPolicy("qiniu", ContractPolicy.EXPIRY_FIRST);
check("七牛云也收余额到期优先", apiExpiry.ok === true, JSON.stringify(apiExpiry));
check(
  "七牛云读回来是 expiry_first",
  platformPolicy("qiniu") === "expiry_first",
  platformPolicy("qiniu"),
);
await setPolicy("qiniu", ContractPolicy.SINGLE);

// 降级是所有平台都有的选项：逐个平台设一遍，再读回来，再设回单一。
for (const platform of ["qoder", "minimax", "workbuddy-cn", "sensenova", "intern-ai"]) {
  const set = await setPolicy(platform, ContractPolicy.FALLBACK);
  check(`${platform} 收降级`, set.ok === true, JSON.stringify(set));
  check(`${platform} 读回来是 fallback`, platformPolicy(platform) === "fallback", platformPolicy(platform));
  const backToSingle = await setPolicy(platform, ContractPolicy.SINGLE);
  check(
    `${platform} 能设回单一`,
    backToSingle.ok === true && platformPolicy(platform) === "single",
    JSON.stringify(backToSingle),
  );
}

const unspecified = await setPolicy("tokenrhythm", ContractPolicy.UNSPECIFIED);
check("UNSPECIFIED 不收", unspecified.ok === false, JSON.stringify(unspecified));
check(
  "错的话说了只认哪几个",
  ["single", "fallback"].every((v) => String(unspecified.message).includes(v)),
  String(unspecified.message),
);
// 契约外的枚举值：线上就是一个不在表里的数字，类型上归 UnknownEnum。
const unknown = await setPolicy("tokenrhythm", 7 as UnknownEnum);
check("不认识的数字不收", unknown.ok === false, JSON.stringify(unknown));
check("给错了的没写进库", platformPolicy("tokenrhythm") === "single", platformPolicy("tokenrhythm"));

const noSuch = await setPolicy("no-such-platform", ContractPolicy.SINGLE);
check("没有这个平台就不改", noSuch.ok === false, JSON.stringify(noSuch));

/* ------------------------------------------------------------------ *
 * 删平台之后，策略那一行跟着没了；同 id 重建不继承旧策略
 * ------------------------------------------------------------------ */

console.log("");
console.log("删平台之后策略那一行");

createOpenPlatform({ id: "residue-demo", label: "Residue Demo", baseUrl: "https://api.residue.test/v1" });
setPlatformPolicy("residue-demo", "fallback");
await (adminService as any).deletePlatform({ id: "residue-demo" }, {});
check("策略那一行没了", policyOf("residue-demo") === 0, String(policyOf("residue-demo")));
// 平台没了，那一行就是一根没人认的指针：同一个 id 建回来时不该凭空继承旧策略。
createOpenPlatform({
  id: "residue-demo",
  label: "Residue Demo Again",
  baseUrl: "https://api.residue2.test/v1",
});
check("重建之后策略是默认的（表里没有那一行）", policyOf("residue-demo") === 0, String(policyOf("residue-demo")));

/* ------------------------------------------------------------------ *
 * 两个平台 id、同一个模拟端
 * ------------------------------------------------------------------ */

// 「qoder 与 qoder-cn 是同一个模拟端」这句话本身：两个平台 id 不同，
// The two platform ids differ but share a kind, so they are the same simulated
// client. Nothing seeds rows at startup: build them from the catalog first.
section("中国区与全球区是同一个模拟端");

ensureSimulatedPlatform("qoder");
ensureSimulatedPlatform("qoder-cn");
check("qoder-cn 是一个平台", platformOf("qoder-cn") !== null, String(platformOf("qoder-cn")?.id));
check(
  "qoder-cn 的 kind 是 qoder（与全球区同一个模拟端）",
  platformOf("qoder-cn")?.kind === "qoder",
  String(platformOf("qoder-cn")?.kind),
);
check(
  "两个平台的 kind 一样，id 不一样",
  platformOf("qoder-cn")?.kind === platformOf("qoder")?.kind &&
    platformOf("qoder-cn")?.id !== platformOf("qoder")?.id,
  `${platformOf("qoder-cn")?.id} / ${platformOf("qoder")?.id}`,
);

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
