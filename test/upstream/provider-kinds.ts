// test/upstream/provider-kinds.ts — kind 登记表：开放平台这一类怎么说话。
//
//   node --experimental-strip-types test/upstream/provider-kinds.ts
//
// 离线：临时数据目录，上游地址是不可解析的域名，不发真请求、不碰真凭据。
//
// 查的是三件事：
//
//   1. kindOf("openai") 登记了：面板上的名字、登录方式、推理凭据
//   2. 平台在可用性里是 ready，目录取的是平台那一行（不是代码里第二份表）
//   3. 模拟端的 label 是它们在面板上的名字（Qoder / WorkBuddy；MiniMax Code 与七牛云不同名）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "provider-kinds-"));
process.env.FACADE_DATA_DIR = tmp;

await import("../../lib/kinds/index.ts");
const { kindOf } = await import("../../lib/upstream/provider-kinds.ts");
const { createOpenPlatform, syncPlatformModels } = await import("../../lib/platform/open-platforms.ts");
const { addAccount } = await import("../../lib/platform/providers.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { platformAvailability } = await import("../../lib/platform/platform-state.ts");

/* ------------------------------------------------------------------ *
 * 一个平台行：一个账号、一把 key、一份写在行上的目录
 * ------------------------------------------------------------------ */

// 可用性要「ready」就得有凭据；「平台那份目录」要成立就得把目录写进行里。
const created = createOpenPlatform({ id: "acme", label: "Acme", baseUrl: "https://acme.invalid/v1" });
check("前提：开放平台建得起来", created.ok === true, created.message);

const added = addAccount({ platform: "acme" });
const accountId = added.id ?? "";
check("前提：账号加得起来", added.ok === true && accountId !== "", added.message);

const keyed = setProviderKeys(accountId, ["sk-acme-1"]);
check("前提：key 写进去了", keyed.ok === true && keyed.count === 1, keyed.message);

syncPlatformModels("acme", ["m-1"], {});

/* ------------------------------------------------------------------ *
 * 1. kind 登记了
 * ------------------------------------------------------------------ */

section("1. kind 登记了");

const kind = kindOf("openai");
check("kindOf(\"openai\") 不是 null", kind !== null, String(kind));
check("面板上的名字是开放平台", kind?.label === "开放平台（OpenAI 兼容）", String(kind?.label));
check("登录方式是 api_key", kind?.login === "api_key", String(kind?.login));
check("推理凭据是 api_key", kind?.inferWith === "api_key", String(kind?.inferWith));
check("平台在可用性里是 ready", platformAvailability("acme").state === "ready", platformAvailability("acme").state);
check(
  "目录是平台那份（一个模型）",
  platformAvailability("acme").ids.join(",") === "m-1",
  platformAvailability("acme").ids.join(","),
);

/* ------------------------------------------------------------------ *
 * 2. 模拟端的名字
 * ------------------------------------------------------------------ */

section("2. 模拟端的名字");

check("Qoder 的 label 是 Qoder", kindOf("qoder")?.label === "Qoder", String(kindOf("qoder")?.label));
check(
  "WorkBuddy 的 label 是 WorkBuddy",
  kindOf("workbuddy")?.label === "WorkBuddy",
  String(kindOf("workbuddy")?.label),
);
check(
  "MiniMax Code 与七牛云是两个名字",
  kindOf("minimax")?.label !== kindOf("qiniu")?.label,
  `${kindOf("minimax")?.label} / ${kindOf("qiniu")?.label}`,
);

finish();
fs.rmSync(tmp, { recursive: true, force: true });
