// test/system/admin-contract.ts — 管理接口的契约与边界（进程内）。
//
//   node --experimental-strip-types test/system/admin-contract.ts
//
// 把 proto/agentfacade/admin/v1/admin.proto 当标准答案：逐个方法核对答复的字段名、
// 类型与语义，再走一遍语义（weight 回写、敏感项、继承、余额、枚举、时间、游标）。
//
// 答复按线上同一份 JSON 选项序列化（lib/admin/dispatch.ts 的 ADMIN_JSON_OPTIONS），
// 所以「零值也写出来」这件事在这里同样成立 —— 进程内与线上看到的是同一套形状。
//
// 传输层的事（鉴权、404、坏 JSON、静态托管、重启）在 test/e2e/admin-transport.ts 里：
// 那些只有经 HTTP 才存在。
//
// 跟 admin-check.ts 的分工：那边看「方法答不答得上」，这边看「答的那份东西跟
// 契约是不是一回事」。

import fs from "node:fs";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import {
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  CheckinState,
} from "../../lib/gen/agentfacade/admin/v1/admin_pb.ts";
import type { UsageEvent } from "../../lib/gen/agentfacade/admin/v1/admin_pb.ts";
import type { BenefitOutcome } from "../../lib/upstream/provider-kinds.ts";
import { check, finish } from "../shared/harness.ts";

type Account = { id: string };
type Lot = { id: string; expiresAt: unknown };
type Lots = { lots?: Lot[] };
type Quota = { upstreamId: string; accountId?: string; balance?: Lots; credits?: Lots; tokenPlan?: unknown };
type ConfigItem = { key: string; label: string; source: string; value: string; secret: boolean; hasValue: boolean };
type CredentialRow = { status: string; expiresAt?: string; remainingSec?: string | number };
type Upstream = { id: string; state: string; enabled?: boolean; credential: CredentialRow };
type Model = { id: string; unpublishedReason?: string; published?: boolean };
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO = path.join(ROOT, "proto/agentfacade/admin/v1/admin.proto");

// 这个进程自己开库，所以数据目录是它自己的：临时目录走系统的 tmpdir（写死 /tmp 在
// Windows 上落到当前盘的根上）。
const LOCAL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-admin-contract-local-"));
process.env.FACADE_DATA_DIR = LOCAL_DATA_DIR;

// 上游全关：不碰任何平台，也不花上游额度。签到那一档也关着，免得这一轮去问上游。
process.env.PERIODIC_ENABLED = "false";
process.env.BENEFITS_DISABLED = "1";
for (const key of ["MINIMAX_CODE", "QODER_GLOBAL", "QODER_CN", "WORKBUDDY_CN", "TOKENRHYTHM"]) {
  process.env[key] = "";
}

/* ------------------------------------------------------------------ *
 * 契约的解析
 * ------------------------------------------------------------------ */

interface Field {
  /** proto 里的名字：upstream_id */
  name: string;
  /** JSON 里的名字：upstreamId */
  json: string;
  /** 字段的类型：string / int64 / CreditLot */
  type: string;
  repeated: boolean;
  optional: boolean;
}

interface Message {
  name: string;
  fields: Field[];
}

/** snake_case → camelCase：proto3 的 JSON 用后者。 */
function jsonName(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** 从契约里读出消息与服务。 */
function parseProto(src: string): {
  messages: Map<string, Message>;
  methods: Map<string, { request: string; response: string }>;
} {
  const clean = src.replace(/\/\/[^\n]*/g, "");
  const messages = new Map<string, Message>();

  const re = /message\s+(\w+)\s*\{/g;
  // A message can hold another one; the inner one is part of the contract too.
  const queue: { name: string; body: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const name = m[1];
    const start = re.lastIndex;
    let depth = 1;
    let i = start;
    while (i < clean.length && depth > 0) {
      const c = clean[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      i++;
    }
    const body = clean.slice(start, i - 1);
    const fields: Field[] = [];
    for (const piece of body.split(";")) {
      const line = piece.trim();
      if (!line) continue;
      const f = /^(repeated\s+|optional\s+)?([\w.]+)\s+(\w+)\s*=\s*\d+$/.exec(line);
      if (!f) continue;
      fields.push({
        name: f[3],
        json: jsonName(f[3]),
        type: f[2],
        repeated: Boolean(f[1]?.startsWith("repeated")),
        optional: Boolean(f[1]?.startsWith("optional")),
      });
    }
    messages.set(name, { name, fields });
    queue.push({ name, body });
    // The inner messages of this one: they were inside the body the scan just
    // stepped over.
    const inner = /message\s+(\w+)\s*\{/g;
    let im: RegExpExecArray | null;
    while ((im = inner.exec(body))) {
      const innerName = im[1];
      const innerStart = inner.lastIndex;
      let depth = 1;
      let j = innerStart;
      while (j < body.length && depth > 0) {
        const c = body[j];
        if (c === "{") depth++;
        else if (c === "}") depth--;
        j++;
      }
      const innerBody = body.slice(innerStart, j - 1);
      const innerFields: Field[] = [];
      for (const piece of innerBody.split(";")) {
        const line = piece.trim();
        if (!line) continue;
        const f = /^(repeated\s+|optional\s+)?([\w.]+)\s+(\w+)\s*=\s*\d+$/.exec(line);
        if (!f) continue;
        innerFields.push({
          name: f[3],
          json: jsonName(f[3]),
          type: f[2],
          repeated: Boolean(f[1]?.startsWith("repeated")),
          optional: Boolean(f[1]?.startsWith("optional")),
        });
      }
      if (!messages.has(innerName)) {
        messages.set(innerName, { name: innerName, fields: innerFields });
        queue.push({ name: innerName, body: innerBody });
      }
    }
  }
  void queue;

  const methods = new Map<string, { request: string; response: string }>();
  const rpc = /rpc\s+(\w+)\s*\(\s*([\w.]+)\s*\)\s*returns\s*\(\s*([\w.]+)\s*\)/g;
  while ((m = rpc.exec(clean))) {
    methods.set(m[1], { request: m[2], response: m[3] });
  }
  return { messages, methods };
}

const contract = parseProto(fs.readFileSync(PROTO, "utf8"));

/**
 * 一个值跟契约里的类型对不对得上。
 *
 * proto3 的 JSON：int64 是字符串（数字会丢精度），int32 是数字，optional 的
 * 字段不给就不出现在 JSON 里，repeated 的字段空的时候是 []。
 */
function typeError(type: string, value: unknown, where: string): string | null {
  switch (type) {
    case "string":
      return typeof value === "string" ? null : `${where} 要是字符串，拿到 ${typeof value}`;
    case "bool":
      return typeof value === "boolean" ? null : `${where} 要是布尔，拿到 ${typeof value}`;
    case "int32":
    case "uint32":
    case "sint32":
    case "double":
    case "float":
      return typeof value === "number" ? null : `${where} 要是数字，拿到 ${typeof value}`;
    case "int64":
    case "uint64":
    case "sint64":
      if (typeof value !== "string") {
        return `${where} 要是字符串（int64 走字符串），拿到 ${typeof value}`;
      }
      return /^-?\d+$/.test(value) ? null : `${where} 是 int64，但不是数字：${value}`;
    default:
      break;
  }
  const message = contract.messages.get(type);
  if (!message) {
    return null;
  }
  return messageError(message, value as Record<string, unknown>, where);
}

/** 一个消息跟契约对不对得上。返回第一处不对的地方。 */
function messageError(message: Message, value: unknown, where: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return `${where} 要是对象，拿到 ${Array.isArray(value) ? "数组" : typeof value}`;
  }
  const obj = value as Record<string, unknown>;
  const known = new Map(message.fields.map((f) => [f.json, f]));
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      return `${where}.${key} 不在契约里`;
    }
  }
  for (const field of message.fields) {
    const has = Object.prototype.hasOwnProperty.call(obj, field.json);
    if (!has) {
      // optional 的字段不给就不出现；消息类型的字段没值时也不出现；repeated
      // 的字段空的时候是 []，但也可能整个没写。别的字段都要在。
      if (field.optional) continue;
      if (field.repeated) continue;
      if (contract.messages.has(field.type)) continue;
      return `${where}.${field.json} 不在答复里`;
    }
    const raw = obj[field.json];
    if (field.repeated) {
      if (!Array.isArray(raw)) {
        return `${where}.${field.json} 要是数组`;
      }
      for (let i = 0; i < raw.length; i++) {
        const err = typeError(field.type, raw[i], `${where}.${field.json}[${i}]`);
        if (err) {
          return err;
        }
      }
      continue;
    }
    const err = typeError(field.type, raw, `${where}.${field.json}`);
    if (err) {
      return err;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * 进程内调管理方法
 * ------------------------------------------------------------------ */

// 动态 import：lib 里的模块在求值时就会开库，而数据目录是上面才定下来的。
const { callAdminMethod } = await import("../../lib/admin/dispatch.ts");
const { simulatedPlatformInput } = await import("../shared/simulated-platform.ts");
// HTTP 那一层在加载的时候登记「热的设置」（ADMIN_CORS_ORIGINS 是其中之一）：不加载
// 它，进程内看到的「待重启」就跟线上不一样（改一个热设置会被当成要重启）。
// 网关加载它，这里也加载它 —— 这一轮验的是线上的那一面。
await import("../../lib/runtime/console.ts");

/** 一次调用的结果。失败是服务方法抛出来的 Connect 错误（带机器码）。 */
interface CallOk {
  ok: true;
  body: any;
}
interface CallFail {
  ok: false;
  body: null;
  /** Connect 的状态码：invalid_argument / not_found / … */
  code: Code;
  /** 机器码：面板靠它分辨失败的原因。 */
  machineCode: string | null;
  message: string;
}

/** 打一个管理方法。 */
async function call(method: string, request: unknown = {}): Promise<CallOk | CallFail> {
  const res = await callAdminMethod(method, request);
  if (res.ok) {
    return { ok: true, body: res.body };
  }
  return { ok: false, body: null, code: res.code, machineCode: res.machineCode, message: res.message };
}

/* ------------------------------------------------------------------ *
 * 这一轮要用的数据
 * ------------------------------------------------------------------ */

// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的模拟客户端
// 行，走面板自己的那条路建出来。
for (const id of ["qoder", "minimax", "workbuddy-cn"]) {
  const made = await call("AddPlatform", simulatedPlatformInput(id));
  if (made.body?.platform?.id !== id) {
    throw new Error(`AddPlatform 没有建出 ${id}：${JSON.stringify(made.body)}`);
  }
}

// 新库里一个账号都没有。凭据、到期时间那几条断言要一个真账号，所以按面板的做法加
// 一个，再往它的会话那一格写一份会话。
const seeded = await call("AddAccount", { platform: "qoder", alias: "契约测试账号" });
// 账号 id 是自增整数，面板给什么就用什么；空串以往会让后面的开关调用指向
// 一个不存在的账号，而断言却照样通过。
const seededId = String(seeded.body?.id ?? "");
if (!seededId) throw new Error(`AddAccount 没有给出账号 id：${JSON.stringify(seeded.body)}`);
{
  const conn = new DatabaseSync(path.join(LOCAL_DATA_DIR, "agentfacade.db"));
  conn.exec("PRAGMA busy_timeout = 5000");
  conn
    .prepare(
      "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
    )
    .run(
      `session:provider:${seededId}`,
      "session",
      JSON.stringify({
        accessToken: "contract-access-token",
        refreshToken: "contract-refresh-token",
        expiresAtMs: Date.now() + 3600_000,
        refreshExpiresAtMs: Date.now() + 30 * 24 * 3600 * 1000,
        generation: 1,
        loginAtMs: Date.now(),
        refreshedAtMs: Date.now(),
      }),
      Date.now(),
    );
  conn.close();
}

// 这一节要用的七牛行，测试自己写进库 —— 写的是迁移后的形状：kind=openai，地址是
// 七牛的推理地址（额度插件按地址认，所以两段凭据的契约才有得验）。
const { QINIU_INFER_BASE } = await import("../../lib/qiniu/config.ts");
{
  const conn = new DatabaseSync(path.join(LOCAL_DATA_DIR, "agentfacade.db"));
  conn.exec("PRAGMA busy_timeout = 5000");
  conn
    .prepare(
      "INSERT OR IGNORE INTO platform " +
        "(id, label, base_url, models, kind, region, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, 'openai', '', ?, ?)",
    )
    .run("qiniu", "qiniu", QINIU_INFER_BASE, "[]", Date.now(), Date.now());
  conn.close();
}

console.log("");
console.log("契约：四十四个方法");

// 每个方法配一个像样的请求。
// 登录那六个：挑不会碰到网络的上游（密码流与回填流），不真的登录。
const CALLS: Array<{ method: string; request: unknown }> = [
  { method: "GetSystemStatus", request: {} },
  { method: "ListUpstreams", request: {} },
  // 开关按账号 id 认人，平台 id 不是账号 id。
  { method: "SetAccountEnabled", request: { accountId: seededId, enabled: true } },
  { method: "ListConfig", request: {} },
  // 用一个后面不会改的键：后面要验「改之前没有待重启」。
  { method: "SetConfig", request: { key: "REQUIRE_API_KEY", value: "false" } },
  { method: "ListAccounts", request: {} },
  { method: "ListCredentials", request: { accountId: "" } },
  { method: "TestCredential", request: { credentialId: "nope:nope" } },
  { method: "RefreshCredential", request: { credentialId: "nope:nope" } },
  { method: "GetBalance", request: {} },
  { method: "GetUsageSummary", request: { upstreamId: "", window: "day" } },
  { method: "ListUsageEvents", request: { limit: 10 } },
  { method: "ListPublishedModels", request: {} },
  // 存一个紧接着就删掉的模型：这一轮验的是答复的形状，失败是一种 Connect
  // 错误（没有响应消息可查）。
  {
    method: "SavePublishedModel",
    request: {
      model: {
        id: "contract-loop",
        displayName: "契约循环",
        strategy: "single",
        targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, enabled: true }],
      },
    },
  },
  { method: "DeletePublishedModel", request: { id: "contract-loop" } },
  { method: "GetBenefitStatus", request: {} },
  { method: "RunBenefitNow", request: {} },
  // ZCode 的活动额度领取：账号不存在时两个方法都答得上来（结论是 failed，
  // 不是 Connect 错误）—— 这两个不在上面那八个「失败走 Connect 错误」的方法里。
  { method: "GetZcodeClaimStatus", request: { providerId: "no-such-account" } },
  {
    method: "ClaimZcodePlan",
    request: {
      providerId: "no-such-account",
      planId: "plan-none",
      campaignId: "camp-none",
      captchaVerifyParam: "captcha-none",
      captchaRegion: "cn",
    },
  },
  { method: "ListModels", request: { upstreamId: "" } },
  { method: "TailLog", request: { lines: 5, filter: "" } },
  // 登录：密码流与回填流不碰网络，也不会真的登录。
  { method: "BeginLogin", request: { upstreamId: "sensenova" } },
  { method: "GetLoginStatus", request: { loginId: "no-such-login" } },
  { method: "CancelLogin", request: { loginId: "no-such-login" } },
  { method: "LoginWithPassword", request: { upstreamId: "qoder", username: "x", password: "y" } },
  { method: "ExchangeLoginCode", request: { upstreamId: "intern-ai", code: "" } },
  { method: "ImportLoginToken", request: { upstreamId: "intern-ai", token: "" } },
  // 段数由插件决定：清掉也要给全段数（空串），数组短了会被拒（防静默丢凭据）。
  { method: "SetProviderKeys", request: { upstreamId: "qiniu", keys: ["", ""] } },
  { method: "ListProviderKinds", request: {} },
  { method: "AddAccount", request: { platform: "qiniu", alias: "契约账号" } },
  { method: "UpdateProvider", request: { id: "qoder", alias: "契约测试账号" } },
  { method: "SetPlatformPolicy", request: { platform: "qoder", policy: "PROVIDER_POLICY_SINGLE" } },
  { method: "DeleteAccount", request: { id: "no-such-account" } },
  { method: "LogoutAccount", request: { accountId: "no-such-account" } },
  // 开放平台：建、改、删、拉目录、额度插件、建平台时能选的那几类。
  // 拉目录放在删掉之后：平台没了就不会去问上游（本测试不发请求）。
  { method: "AddPlatform", request: { id: "contract-open", label: "契约开放平台", baseUrl: "https://api.contract-open.test/v1" } },
  { method: "UpdatePlatform", request: { id: "contract-open", label: "契约开放平台改", baseUrl: "https://api.contract-open.test/v1", quotaPlugin: "" } },
  { method: "DeletePlatform", request: { id: "contract-open" } },
  { method: "RefreshPlatformModels", request: { platformId: "contract-open" } },
  { method: "ListQuotaPlugins", request: {} },
  { method: "ListPlatformKinds", request: {} },
  // 人工模型元数据：qoder 是模板平台，本来就一条人工条目也没有，发空列表
  // 等于把「本来就没有」再写一遍 —— 库里不留行，后面的断言读不到变化。
  // （覆盖语义下空列表什么都不改，所以它仍然是一次无害的调用。）
  { method: "ListModelOverrides", request: { platformId: "qoder" } },
  // 写一条紧接着就删掉的人工条目：同上，失败走 Connect 错误。
  { method: "SetModelOverrides", request: { platformId: "qoder", overrides: [{ id: "contract-temp" }] } },
  { method: "DeleteModelOverride", request: { platformId: "qoder", modelId: "contract-temp" } },
];

check("契约里有四十四个方法", contract.methods.size === 44, String(contract.methods.size));
// RestartSystem 会让进程退出，单独在最后试（test/e2e/admin-transport.ts）。
check(
  "测的方法与契约一一对上（RestartSystem 单独试）",
  CALLS.length + 1 === contract.methods.size && CALLS.every((c) => contract.methods.has(c.method)),
  `${CALLS.length} vs ${contract.methods.size}`,
);

for (const { method, request } of CALLS) {
  const spec = contract.methods.get(method);
  if (!spec) {
    check(`${method} 在契约里`, false);
    continue;
  }
  const res = await call(method, request);
  if (!res.ok) {
    check(`${method} 答得上来`, false, `${res.code} ${res.message}`);
    continue;
  }
  const err = messageError(contract.messages.get(spec.response)!, res.body, method);
  check(`${method} 的答复跟契约一致`, err === null, err ?? "");
}

// 模型的元数据：倍率是 optional（没报价与免费是两件事），默认档那一格没有了
// （目录里没有它，写了也到不了路由，存下来只会骗人）。
const overrideFields = contract.messages.get("ModelOverride")!.fields;
check(
  "ModelOverride 没有「默认档」这一格",
  overrideFields.every((f) => f.json !== "defaultEffort"),
  JSON.stringify(overrideFields.map((f) => f.json)),
);
const overrideCredits = overrideFields.find((f) => f.json === "credits");
check(
  "ModelOverride 的倍率是 optional double",
  overrideCredits?.optional === true && overrideCredits?.type === "double",
  JSON.stringify(overrideCredits),
);
const catalogCredits = contract.messages.get("CatalogModel")!.fields.find((f) => f.json === "credits");
check(
  "CatalogModel 的倍率是 optional double（缺格 ≠ 0）",
  catalogCredits?.optional === true && catalogCredits?.type === "double",
  JSON.stringify(catalogCredits),
);

// 平台这一层不再报「目录归不归上游」：判据是平台的族（PlatformKind.category）。
const catalogOwnerField = contract.messages.get("Upstream")!.fields.find((f) => f.json === "modelsFromUpstream");
check(
  "Upstream 没有 models_from_upstream（目录归谁由平台的族决定）",
  catalogOwnerField === undefined,
  JSON.stringify(catalogOwnerField),
);
const kindCategoryField = contract.messages.get("PlatformKind")!.fields.find((f) => f.json === "category");
check(
  "PlatformKind 有 category（判据是族）",
  kindCategoryField?.type === "string" && kindCategoryField?.repeated === false,
  JSON.stringify(kindCategoryField),
);
// 删一条人工条目要有自己的一条路：覆盖语义下「没发来」不再等于删。
const deleteOverrideMethod = contract.methods.get("DeleteModelOverride");
check(
  "DeleteModelOverride 收发的那两条消息",
  deleteOverrideMethod?.request === "DeleteModelOverrideRequest" &&
    deleteOverrideMethod?.response === "DeleteModelOverrideResponse",
  JSON.stringify(deleteOverrideMethod),
);
const deleteOverrideFields = contract.messages.get("DeleteModelOverrideRequest")!.fields;
check(
  "DeleteModelOverrideRequest 是 platform_id + model_id",
  JSON.stringify(deleteOverrideFields.map((f) => [f.json, f.type])) ===
    JSON.stringify([["platformId", "string"], ["modelId", "string"]]),
  JSON.stringify(deleteOverrideFields.map((f) => [f.json, f.type])),
);

// 请求的字段名：契约里没有的名字要被拒（或者至少不能被当成值）。
const specListCred = contract.methods.get("ListCredentials")!;
check("ListCredentials 的请求有 accountId", specListCred.request === "ListCredentialsRequest");
const reqMsg = contract.messages.get("ListCredentialsRequest")!;
check(
  "ListCredentialsRequest 只有 accountId",
  reqMsg.fields.length === 1 && reqMsg.fields[0].json === "accountId",
  JSON.stringify(reqMsg.fields.map((f) => f.json)),
);

// 拼错的字段名被当成没有给（跟线上 Connect 的默认一样：不是错，是没给）。
const badField = await call("ListCredentials", { accountid: "qoder-cn" });
check("请求里拼错的字段名被忽略", badField.ok, JSON.stringify(badField.ok ? badField.body : badField));

// 字段类型不对的请求：线上 Connect 把它变成 invalid_argument 的错误答复（400），
// 进程内也必须是「一次失败的调用」，不是抛异常 —— 两边对不上，接缝就白搭了。
const badType = await call("ListUsageEvents", { limit: "abc" });
check(
  "请求里类型不对的是一次失败的调用",
  !badType.ok && badType.code === Code.InvalidArgument,
  JSON.stringify(badType.ok ? badType.body : { code: badType.code }),
);
check(
  "解析失败没有机器码（机器码是服务层给的）",
  !badType.ok && badType.machineCode === null,
  JSON.stringify(badType.ok ? badType.body : { machineCode: badType.machineCode }),
);
// 服务方法报的错：状态码与机器码都带（面板靠机器码分辨失败的原因）。
const badPlatform = await call("AddPlatform", { id: "", label: "空 id", baseUrl: "" });
check(
  "服务方法报的错带机器码",
  !badPlatform.ok && badPlatform.machineCode === "PLATFORM_ID_MISSING" && badPlatform.code === Code.InvalidArgument,
  JSON.stringify(badPlatform.ok ? badPlatform.body : { code: badPlatform.code, machineCode: badPlatform.machineCode }),
);

console.log("");
console.log("语义：敏感项、继承、余额、游标、时间");

// The panel reads each account's fallback order from ListAccounts, so the stored weight must survive this round trip
const weightUpdate = await call("UpdateProvider", { id: seededId, alias: "契约测试账号", weight: 37 });
check("账号 weight 写得进去", weightUpdate.body?.ok === true, JSON.stringify(weightUpdate.body));
const weightAccounts = await call("ListAccounts");
const weighted = (weightAccounts.body?.accounts ?? []).find((a: Account) => a.id === seededId);
check("ListAccounts 返回账号的 weight", weighted?.weight === 37, JSON.stringify(weighted));
// ListConfig：敏感项的值是空串，hasValue 单独说有没有值。
const config = await call("ListConfig");
const items: ConfigItem[] = Array.isArray(config.body?.items) ? config.body.items : [];
check("配置项列出来了", items.length > 0, String(items.length));
const secrets = items.filter((i) => i.secret === true);
// 目前没有真正带密钥的配置项（凭据在 secrets 表里，不在配置里），所以这里
// 不断言「一定有敏感项」——断言的是处理方式：敏感项的值是空串、不带真值。
check("敏感项的值是空串", secrets.every((i) => i.value === ""), JSON.stringify(secrets.slice(0, 2)));
check("敏感项有 hasValue", secrets.every((i) => typeof i.hasValue === "boolean"), JSON.stringify(secrets.slice(0, 2)));
check(
  "敏感项的 value 里没有真值",
  secrets.every((i) => !/…|\*/.test(i.value)),
  JSON.stringify(secrets.slice(0, 2)),
);
check(
  "没有掩码一样的值",
  items.every((i) => i.value !== "***"),
  JSON.stringify(items.filter((i) => i.value === "***").map((i) => i.key)),
);
// REQUIRE_API_KEY 是开关，不是密钥：名字撞上了 _KEY 后缀而已，值要看得见。
const requireKey = items.find((i) => i.key === "REQUIRE_API_KEY");
check("开关类的键不是敏感项", requireKey?.secret === false, JSON.stringify(requireKey));
const plain = items.filter((i) => i.secret !== true);
check("不敏感的项有值", plain.every((i) => typeof i.value === "string"), JSON.stringify(plain.slice(0, 2)));
check(
  "来源是三种之一",
  items.every((i) => ["database", "environment", "default"].includes(i.source)),
  JSON.stringify(items.map((i) => i.source).filter((s) => !["database", "environment", "default"].includes(s))),
);

// ListPublishedModels：optional 的字段不给就不在 JSON 里；给了就在。
const saveInherit = await call("SavePublishedModel", {
  model: {
    id: "contract-inherit",
    displayName: "继承",
    strategy: "single",
    enabled: true,
    targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
  },
});
check(
  "模型存得进去（答复里没有 ok 与 message 两格）",
  saveInherit.body?.id === "contract-inherit" &&
    !("ok" in (saveInherit.body ?? {})) &&
    !("message" in (saveInherit.body ?? {})),
  JSON.stringify(saveInherit.body),
);

const saveExplicit = await call("SavePublishedModel", {
  model: {
    id: "contract-explicit",
    displayName: "写死",
    strategy: "single",
    enabled: true,
    contextWindow: 123456,
    maxOutputTokens: 4096,
    reasoning: false,
    toolCall: true,
    effortOptions: ["low", "high"],
    targets: [{ groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, position: 0, enabled: true }],
  },
});
check("带元数据的模型存得进去", saveExplicit.body?.id === "contract-explicit", JSON.stringify(saveExplicit.body));

const listed = await call("ListPublishedModels");
// The assertions pass `row && boolean` to check(), which a typed find() result rejects
const models: any[] = Array.isArray(listed.body?.models) ? listed.body.models : [];
const inheritModel = models.find((m) => m.id === "contract-inherit");
const explicitModel = models.find((m) => m.id === "contract-explicit");
check("继承的模型读得回来", Boolean(inheritModel));
check(
  "继承的 optional 字段不在 JSON 里",
  inheritModel &&
    inheritModel.contextWindow === undefined &&
    inheritModel.maxOutputTokens === undefined &&
    inheritModel.reasoning === undefined &&
    inheritModel.toolCall === undefined,
  JSON.stringify(inheritModel),
);
check(
  "给定的 optional 字段读得回来",
  explicitModel &&
    explicitModel.contextWindow === 123456 &&
    explicitModel.maxOutputTokens === 4096 &&
    explicitModel.reasoning === false &&
    explicitModel.toolCall === true,
  JSON.stringify(explicitModel),
);
check("effortOptions 读得回来", Array.isArray(explicitModel?.effortOptions), JSON.stringify(explicitModel?.effortOptions));

// GetBalance：每条额度带着上游与账号。余额、积分、套餐额度是三样东西，
// 各是各的 —— 不能混着看。
const balance = await call("GetBalance");
const quotas: Quota[] = Array.isArray(balance.body?.quotas) ? balance.body.quotas : [];
check("额度答得上来", balance.ok);
check(
  "每条额度有 upstreamId 与 accountId",
  quotas.every((q) => typeof q.upstreamId === "string" && q.upstreamId.length > 0 && typeof q.accountId === "string" && q.accountId.length > 0),
  JSON.stringify(quotas.slice(0, 2)),
);
check(
  "余额的批次带着到期时间",
  quotas.every((q) => (q.balance?.lots ?? []).every((l: Lot) => typeof l.id === "string" && l.expiresAt !== undefined)),
  JSON.stringify(quotas.slice(0, 1)),
);
check(
  "积分的批次带着到期时间",
  quotas.every((q) => (q.credits?.lots ?? []).every((l: Lot) => typeof l.id === "string" && l.expiresAt !== undefined)),
  JSON.stringify(quotas.slice(0, 1)),
);
check(
  "一条额度不会同时是余额和积分",
  quotas.every((q) => !(q.balance && q.credits)),
  JSON.stringify(quotas.filter((q) => q.balance && q.credits)),
);
const oneBalance = await call("GetBalance", { upstreamId: "tokenrhythm" });
check(
  "额度能按上游筛",
  Array.isArray(oneBalance.body?.quotas) && oneBalance.body.quotas.every((q: Quota) => q.upstreamId === "tokenrhythm"),
  JSON.stringify(oneBalance.body?.quotas?.map((q: Quota) => q.upstreamId)),
);
check(
  "TokenRhythm 报的是余额（钱），不是积分",
  oneBalance.body?.quotas?.every((q: Quota) => q.balance && !q.credits),
  JSON.stringify(oneBalance.body?.quotas),
);

// GetSystemStatus：面板能改的设置是热的，改完就生效，没有待重启的东西。
const before = await call("GetSystemStatus");
check("改之前没有待重启", before.body?.pendingRestart === false, JSON.stringify(before.body?.pendingRestart));
const setConfig = await call("SetConfig", { key: "ADMIN_CORS_ORIGINS", value: "123456" });
check("配置改得掉", setConfig.body?.ok === true, JSON.stringify(setConfig.body));
check("改完立刻生效", setConfig.body?.pendingRestart === false, JSON.stringify(setConfig.body));
const after = await call("GetSystemStatus");
check("改之后也没有待重启", after.body?.pendingRestart === false, JSON.stringify(after.body?.pendingRestart));
const setUpstream = await call("SetAccountEnabled", { accountId: seededId, enabled: true });
check("账号开关改得掉", setUpstream.body?.ok === true, JSON.stringify(setUpstream.body));
check("改了账号立刻生效", setUpstream.body?.pendingRestart === false, JSON.stringify(setUpstream.body));
const listConfigAfter = await call("ListConfig");
check(
  "改了之后配置项的来源是 database",
  listConfigAfter.body?.items?.some((i: ConfigItem) => i.key === "ADMIN_CORS_ORIGINS" && i.source === "database"),
  JSON.stringify(listConfigAfter.body?.items?.find((i: ConfigItem) => i.key === "ADMIN_CORS_ORIGINS")),
);

// 平台自己没有开关：`enabled` 是「名下有没有开着的账号」。开关在账号上，是热的。
await call("SetAccountEnabled", { accountId: seededId, enabled: false });
const offBody = await call("ListUpstreams");
const offUpstream = (offBody.body?.upstreams ?? []).find((u: Upstream) => u.id === "qoder");
check("账号关着的时候平台是关的", offUpstream?.enabled === false, JSON.stringify(offUpstream?.enabled));
const switched = await call("SetAccountEnabled", { accountId: seededId, enabled: true });
check("账号开关改得掉", switched.body?.ok === true, JSON.stringify(switched.body));
const afterSwitch = await call("ListUpstreams");
const switchedUpstream = (afterSwitch.body?.upstreams ?? []).find((u: Upstream) => u.id === "qoder");
check("改完 enabled 是改后的值", switchedUpstream?.enabled === true, JSON.stringify(switchedUpstream));
// 答复里没有「待生效」这个字段了。
check("上游没有待生效的字段", !("pending" in (switchedUpstream ?? {})), JSON.stringify(switchedUpstream));

// 配置项：每项都有给人看的名字，名字不是 env 的键名。
check("配置项都有名字", items.every((i: ConfigItem) => typeof i.label === "string" && i.label.length > 0));
check("名字不是键名", items.every((i: ConfigItem) => i.label !== i.key));
check(
  "名字不是 env 键名的样子",
  items.every((i: ConfigItem) => !/^[A-Z][A-Z0-9_]+$/.test(i.label)),
  JSON.stringify(items.filter((i: ConfigItem) => /^[A-Z][A-Z0-9_]+$/.test(i.label)).map((i: ConfigItem) => i.key)),
);

// 套餐额度：只有 MiniMax 有这个。
check(
  "套餐额度只有 MiniMax 有",
  quotas.every((q: Quota) => q.tokenPlan === undefined || q.upstreamId === "minimax"),
  JSON.stringify(quotas.map((q: Quota) => [q.upstreamId, q.tokenPlan !== undefined])),
);

// 时间：毫秒还是秒。
const upstreams = await call("ListUpstreams");
const list: Upstream[] = Array.isArray(upstreams.body?.upstreams) ? upstreams.body.upstreams : [];

// 三个枚举：值只能是契约里那几个。
const UPSTREAM_STATES = [
  "UPSTREAM_STATE_READY",
  "UPSTREAM_STATE_DISABLED",
  "UPSTREAM_STATE_NO_CREDENTIAL",
  "UPSTREAM_STATE_CREDENTIAL_EXPIRED",
  "UPSTREAM_STATE_CREDENTIAL_REJECTED",
  "UPSTREAM_STATE_OUT_OF_CREDITS",
  "UPSTREAM_STATE_LOGGING_IN",
];
const CREDENTIAL_STATES = [
  "CREDENTIAL_STATE_AUTHENTICATED",
  "CREDENTIAL_STATE_MISSING",
  "CREDENTIAL_STATE_EXPIRED",
  "CREDENTIAL_STATE_ERROR",
  "CREDENTIAL_STATE_USABLE",
  "CREDENTIAL_STATE_ANONYMOUS",
];
const UNPUBLISHED_REASONS = [
  "UNPUBLISHED_REASON_DISABLED",
  "UNPUBLISHED_REASON_UPSTREAM_DISABLED",
  "UNPUBLISHED_REASON_NO_CREDENTIAL",
  "UNPUBLISHED_REASON_MODEL_GONE",
  "UNPUBLISHED_REASON_TARGET_DISABLED",
  "UNPUBLISHED_REASON_NO_TARGET",
];
check(
  "上游的 state 是契约里的枚举",
  list.every((u: Upstream) => UPSTREAM_STATES.includes(u.state)),
  JSON.stringify(list.map((u: Upstream) => u.state)),
);
check(
  "凭据的 status 是契约里的枚举",
  list.every((u: Upstream) => CREDENTIAL_STATES.includes(u.credential?.status)),
  JSON.stringify(list.map((u: Upstream) => u.credential?.status)),
);
const publishedModels = await call("ListPublishedModels");
const publishedList: Model[] = Array.isArray(publishedModels.body?.models) ? publishedModels.body.models : [];
check(
  "没公布的原因是契约里的枚举（公布了就没有这个字段）",
  publishedList.every((m: Model) => m.unpublishedReason === undefined || UNPUBLISHED_REASONS.includes(m.unpublishedReason)),
  JSON.stringify(publishedList.map((m: Model) => [m.id, m.unpublishedReason])),
);
check(
  "公布了就没有理由，没公布一定有理由",
  publishedList.every((m: Model) => (m.published === true) === (m.unpublishedReason === undefined)),
  JSON.stringify(publishedList.map((m: Model) => [m.id, m.published, m.unpublishedReason])),
);

const cred = list.map((u) => u.credential).find((c) => c && c.expiresAt !== "0");
check("有一个带到期时间的凭据", Boolean(cred), JSON.stringify(list.map((u) => u.credential?.status)));
if (cred) {
  const expires = Number(cred.expiresAt);
  const remaining = Number(cred.remainingSec);
  check("expiresAt 是毫秒", expires > 1_000_000_000_000, String(expires));
  check("remainingSec 是秒", remaining > 0 && remaining < 100_000_000, String(remaining));
  check(
    "两者说的是同一件事",
    Math.abs(expires - (Date.now() + remaining * 1000)) < 120_000,
    `${expires} vs ${Date.now() + remaining * 1000}`,
  );
}
const status = await call("GetSystemStatus");
check("uptimeSec 是秒", Number(status.body?.uptimeSec) >= 0 && Number(status.body?.uptimeSec) < 100_000, String(status.body?.uptimeSec));

// GetUsageSummary 的窗口。
for (const w of ["hour", "day", "week", "month", "24h", "3d", "12h", "", "all"]) {
  const res = await call("GetUsageSummary", { window: w });
  check(`窗口 ${w || "(空)"} 答得上来`, res.ok && res.body?.total !== undefined, res.ok ? String(res.body?.total) : String(res.code));
}

// ListUsageEvents：游标翻页不重不漏。
const events = await call("ListUsageEvents", { limit: 100 });
const list0: UsageEvent[] = Array.isArray(events.body?.events) ? events.body.events : [];
check("用量明细答得上来", events.ok);
if (list0.length >= 2) {
  const descending = list0.every((e, i) => i === 0 || BigInt(list0[i - 1].id) > BigInt(e.id));
  check("新的在前", descending, JSON.stringify(list0.map((e) => e.id)));
  const cursor = list0[list0.length - 1].id;
  const next = await call("ListUsageEvents", { limit: 100, beforeId: cursor });
  const second: UsageEvent[] = Array.isArray(next.body?.events) ? next.body.events : [];
  check("游标只给更早的那些", second.every((e) => BigInt(e.id) < BigInt(cursor)), JSON.stringify(second.map((e) => e.id)));
  check("游标翻页不重复", !second.some((e) => list0.some((f) => f.id === e.id)));
  const union = [...list0, ...second].map((e) => e.id);
  check("游标翻页不漏", new Set(union).size === union.length, JSON.stringify(union));
  check("明细的 client 是空串", list0.every((e) => e.client === ""), JSON.stringify(list0.map((e) => e.client)));
  check("明细的 ts 是毫秒", list0.every((e) => Number(e.ts) > 1_000_000_000_000), JSON.stringify(list0.map((e) => e.ts)));
} else {
  console.log("  --   没有用量行，游标那几项跳过");
}

// 别的窗口取值也不是 400。
for (const w of ["nonsense", "7d", "1h", "30d", "week"]) {
  const res = await call("GetUsageSummary", { window: w });
  check(`窗口 ${w} 不报错`, res.ok, res.ok ? "" : String(res.code));
}

console.log("");
console.log("凭据：空串占位");

// 七牛的凭据是两段：推理 key 与门户 cookie，位置就是顺序。接口那边不能把空串
// 过滤掉 —— 过滤掉之后「只填 cookie」（["", "c=1"]）就变成了「只填 API key」。
// 放在最后写：门户 cookie 一旦写上，网关会拿它去问门户要额度，而这个测试
// 不打网络。
const qiniuAccount = await call("AddAccount", { platform: "qiniu", alias: "契约测试七牛" });
const qiniuId = String(qiniuAccount.body?.id ?? "");
check("加好了七牛云的账号", /^\d+$/.test(qiniuId), JSON.stringify(qiniuAccount.body));
const qiniuKeys = await call("SetProviderKeys", { upstreamId: qiniuId, keys: ["", "c=1"] });
check("只填 cookie 写成功了", qiniuKeys.ok, JSON.stringify(qiniuKeys.ok ? qiniuKeys.body : qiniuKeys));
check("只填 cookie 写进去一段", qiniuKeys.body?.count === 1, JSON.stringify(qiniuKeys.body));
// 答复里没有 message 了：写了哪几段只剩日志（服务那一侧打一行）。
check(
  "答复里只有 count（没有 ok 与 message）",
  !("ok" in (qiniuKeys.body ?? {})) && !("message" in (qiniuKeys.body ?? {})),
  JSON.stringify(qiniuKeys.body),
);

console.log("");
console.log("权益：签到那一行写什么");

// The summary is the panel's own wording, and it depends on what the check-in
// said -- not on the credits alone. It runs here: the service module has no
// check-in result to show (its accounts are not signed in).
{
  const { adminService } = await import("../../lib/admin/service.ts");
  const { benefits } = await import("../../lib/runtime/benefits.ts");
  const { addAccount } = await import("../../lib/platform/providers.ts");
  const { ensureSimulatedPlatform } = await import("../shared/simulated-platform.ts");
  ensureSimulatedPlatform("qoder-cn");
  const account = addAccount({ platform: "qoder-cn" });
  const accountId = String(account.id ?? "");
  check("加好了中国区的账号", account.ok === true && accountId !== "", JSON.stringify(account));

  /** 给一次签到的结果，看面板上那一行写出来的是什么。 */
  const summaryOf = async (outcome: Record<string, unknown>): Promise<string> => {
    benefits.lastRun.lastOutcome = [outcome as any];
    const res = await adminService.getBenefitStatus!({} as any, {} as any);
    // 签到是账号的事：行按 accountId 找；upstreamId 是它所属的平台。
    const row = (res.benefits ?? []).find((b) => b.accountId === accountId);
    return String(row?.summary ?? "");
  };

  // 字段语义钉死：upstream_id 是平台 id，account_id 是账号 id，不能混。
  benefits.lastRun.lastOutcome = [];
  const pinned = await adminService.getBenefitStatus!({} as any, {} as any);
  const row = (pinned.benefits ?? []).find((b) => b.accountId === accountId);
  check("upstreamId 是平台 id", row?.upstreamId === "qoder-cn", String(row?.upstreamId));
  check("accountId 是账号 id", row?.accountId === accountId, String(row?.accountId));
  const at = new Date().toISOString();

  check(
    "没成功就是「签到未成功」",
    (await summaryOf({ upstream: accountId, ok: false, credits: 0, report: [], at })) === "签到未成功",
  );
  check(
    "签到了也拿到了积分",
    (await summaryOf({ upstream: accountId, ok: true, credits: 100, signedIn: true, report: [], at })) ===
      "今日已签到 +100",
  );
  const signedInNoCredits = await summaryOf({
    upstream: accountId,
    ok: true,
    credits: 0,
    signedIn: true,
    report: [],
    at,
  });
  check("签到了但这次没有积分", signedInNoCredits === "今日已签到", signedInNoCredits);
  check(
    "签到了但没有积分不能写成「今日暂无新活动」",
    signedInNoCredits !== "今日暂无新活动",
    signedInNoCredits,
  );
  // 问不出来 ≠ 没签：平台把签到状态放在够不着的地方时，面板只能说「不知道」，
  // 不能替平台说它今天没签到。
  const statusUnavailable = await summaryOf({
    upstream: accountId,
    ok: true,
    credits: 0,
    statusUnavailable: true,
    report: [],
    at,
  });
  check("问不出来就是「今日签到状态未知」", statusUnavailable === "今日签到状态未知", statusUnavailable);
  check(
    "问不出来不能写成「今日尚未签到」",
    statusUnavailable !== "今日尚未签到",
    statusUnavailable,
  );
  // 没有可领活动时也说清今天签没签：平台答得上、今天没签，就写「今日尚未签到」，
  // 不能拿「不知道」顶上去。
  const notSigned = await summaryOf({ upstream: accountId, ok: true, credits: 0, report: [], at });
  check("没有可领活动就是「今日尚未签到」", notSigned === "今日尚未签到", notSigned);
  check(
    "没有可领活动不能写成「今日签到状态未知」",
    notSigned !== "今日签到状态未知",
    notSigned,
  );

  // 状态与那行字分开钉：面板从 checkinState 拿颜色，不靠解析那句话。
  // WorkBuddy / MiniMax 从来不设 signedIn 时，这三条全会掉到 NOT_SIGNED ——
  // 上游明明说了签过。修完后映射只有一条路：outcome.signedIn 决定 SIGNED。
  const stateOf = async (outcome: Record<string, unknown>): Promise<number> => {
    benefits.lastRun.lastOutcome = [outcome as any];
    const res = await adminService.getBenefitStatus!({} as any, {} as any);
    const row = (res.benefits ?? []).find((b) => b.accountId === accountId);
    return Number(row?.checkinState ?? -1);
  };
  check(
    "签到了映射成 SIGNED",
    (await stateOf({ upstream: accountId, ok: true, credits: 0, signedIn: true, report: [], at })) ===
      CheckinState.SIGNED,
  );
  check(
    "问不到映射成 UNKNOWN",
    (await stateOf({ upstream: accountId, ok: true, credits: 0, statusUnavailable: true, report: [], at })) ===
      CheckinState.UNKNOWN,
  );
  check(
    "没签映射成 NOT_SIGNED",
    (await stateOf({ upstream: accountId, ok: true, credits: 0, report: [], at })) ===
      CheckinState.NOT_SIGNED,
  );

  // The row is what the panel renders. Pin the numeric fields against the
  // outcome so a constant here cannot pass as a valid value
  // 返回类型不写死成 BenefitStatus：答复里的字段类型是 MessageInit，find 出来的
  // 元素不是 Message。这里只读字段，让 TS 自己推就够了。
  const rowOf = async (outcome: BenefitOutcome | null) => {
    benefits.lastRun.lastOutcome = outcome ? [outcome] : [];
    const res = await adminService.getBenefitStatus!({} as any, {} as any);
    const rows = res.benefits ?? [];
    return rows.find((b) => b.accountId === accountId);
  };

  // A sign-in that paid credits reports the exact upstream number, and the
  // summary quotes that same number -- a hardcoded constant breaks both
  const paid = await rowOf({ upstream: accountId, ok: true, credits: 100, signedIn: true, report: [], at });
  check("签到带积分时 credits 是上游报的那个数", paid?.credits === 100, String(paid?.credits));
  const quoted = /\+(\d+)/.exec(paid?.summary ?? "")?.[1];
  check(
    "summary 里的数字与 credits 一致",
    quoted !== undefined && Number(quoted) === paid?.credits,
    `${paid?.summary} / credits=${paid?.credits}`,
  );

  // A sign-in that paid nothing is still a sign-in; "+0" would invent a payout
  const unpaid = await rowOf({ upstream: accountId, ok: true, credits: 0, signedIn: true, report: [], at });
  check("签到零积分时 credits 是 0", unpaid?.credits === 0, String(unpaid?.credits));
  check("零积分的 summary 不带「+0」", !/\+0/.test(unpaid?.summary ?? ""), unpaid?.summary ?? "");
  // Never asked is unknown, not "not signed in": credits stay at the zero
  // sentinel and the state says UNKNOWN
  const never = await rowOf(null);
  check("没问过时 credits 是 0", never?.credits === 0, String(never?.credits));
  check(
    "没问过时 checkinState 是 UNKNOWN",
    never?.checkinState === CheckinState.UNKNOWN,
    String(never?.checkinState),
  );
}

console.log("");
console.log("额度：小数在进 proto 之前取整");

// The service module is already loaded (the check-in summary above needs it),
// and it got its data dir from the top of this file.
const { quotaMessage } = await import("../../lib/admin/service.ts");

// 契约里 TokenPlanWindow 的两个百分比是 int32，而上游给的是算出来的小数
// （端砚报 95.458552）。不取整的话 JSON 里就是小数，客户端解码时整页报错
// （2026-10-28 真出过）。这里直接走服务里的那步转换。
const quota = quotaMessage({
  upstreamId: "intern-ai-test",
  accountId: "intern-ai-test",
  balance: {
    availableCny: 12.345,
    currency: "CNY",
    lots: [{ id: "lot-1", sourceLabel: "赠金", remainingCny: 3.21, expiresAt: 1793188800123.7, status: "" }],
    nextExpiryAt: 1793188800123.7,
    expiringCny: 1.11,
  },
  credits: {
    total: 100.5,
    used: 4.25,
    remaining: 96.25,
    lots: [{ id: "credit-1", sourceLabel: "签到", remaining: 96.25, expiresAt: 1793188800123.7, status: "" }],
    note: "",
  },
  tokenPlan: {
    windows: [
      {
        label: "墨点",
        intervalPercent: 97.5104,
        weeklyPercent: 95.458552,
        intervalEndsAt: 1793188800123.7,
        weeklyEndsAt: 1793188800000.4,
      },
    ],
  },
});
const window = quota.tokenPlan?.windows?.[0];
check("额度里有窗口", Boolean(window));
check("weeklyPercent 取整成 95", window?.weeklyPercent === 95, String(window?.weeklyPercent));
check("intervalPercent 取整成 98", window?.intervalPercent === 98, String(window?.intervalPercent));
check(
  "intervalEndsAt 是整数毫秒",
  Number.isInteger(Number(window?.intervalEndsAt)),
  String(window?.intervalEndsAt),
);
check(
  "weeklyEndsAt 是整数毫秒",
  Number.isInteger(Number(window?.weeklyEndsAt)),
  String(window?.weeklyEndsAt),
);
check(
  "余额批次的时间戳是整数毫秒",
  Number.isInteger(Number(quota.balance?.lots?.[0]?.expiresAt)),
  String(quota.balance?.lots?.[0]?.expiresAt),
);
check(
  "积分批次的时间戳是整数毫秒",
  Number.isInteger(Number(quota.credits?.lots?.[0]?.expiresAt)),
  String(quota.credits?.lots?.[0]?.expiresAt),
);
// 客户端解码 JSON：出事的正是这一步。int32 里带小数，fromJson 会报
// “expected number (int32), got 95.458552”。
try {
  const json = toJsonString(TokenPlanWindowSchema, window!);
  const parsed = JSON.parse(json) as { intervalPercent?: number; weeklyPercent?: number };
  check("JSON 里百分比是整数", Number.isInteger(parsed.intervalPercent) && Number.isInteger(parsed.weeklyPercent), json);
  fromJsonString(TokenPlanWindowSchema, json);
  check("窗口能被 protobuf JSON 编码再解码", true);
} catch (e) {
  check("窗口能被 protobuf JSON 编码再解码", false, String(e));
}
try {
  fromJsonString(UpstreamQuotaSchema, toJsonString(UpstreamQuotaSchema, quota));
  check("整条额度能被 protobuf JSON 编码再解码", true);
} catch (e) {
  check("整条额度能被 protobuf JSON 编码再解码", false, String(e));
}

// 先关库，再删目录：Windows 上开着的库删不掉（EPERM）。
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(LOCAL_DATA_DIR, { recursive: true, force: true });
finish();
