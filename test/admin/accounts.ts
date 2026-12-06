// test/admin/accounts.ts — 账号这一层的凭据：凭据表、推理凭据、删账号。
// 实体在 lib/platform/credentials.ts（凭据表与推理凭据）与 lib/admin/accounts/manage.ts（删账号）。
//
//   node --experimental-strip-types test/admin/accounts.ts
//
// 离线：临时数据目录，不发请求，不碰真凭据。
//
// 并入自 test/platform/open-platform-account.ts。那一份里的断言分三个主体：
// 凭据写入（setProviderKeys / openPlatformOfAccount）在 test/admin/credentials.ts，
// 平台状态（platformAvailability）在 test/admin/platform-state.ts，账号这一层
// （credentialsOf / inferenceCredentialOf / deleteAccount）在这里。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish, section } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "admin-accounts-"));
process.env.FACADE_DATA_DIR = tmp;

const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
const { addAccount, provider } = await import("../../lib/platform/providers.ts");
const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
const { deleteAccount } = await import("../../lib/admin/accounts/manage.ts");
const { canInfer, credentialsOf, inferenceCredentialOf } = await import("../../lib/platform/credentials.ts");
const { openPlatformKeyId, openPlatformKeyOf } = await import(
  "../../lib/upstream/open-platform-credentials.ts"
);
const { CredentialState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");
const { store } = await import("../../lib/store/index.ts");

// 一个开放平台与它名下的账号：下面每一条断言只看这个账号。
createOpenPlatform({
  id: "acme",
  label: "Acme",
  baseUrl: "https://api.acme.test/v1",
});
const accountId = addAccount({ platform: "acme" }).id ?? "";
const kind = provider(accountId)?.kind ?? "";

section("没有填 key");

check("凭据表里没有行", credentialsOf(accountId).length === 0, JSON.stringify(credentialsOf(accountId)));
check("没有推理凭据", inferenceCredentialOf(accountId) === null, JSON.stringify(inferenceCredentialOf(accountId)));

section("凭据表");

// 填一把 key：写凭据那一层在 test/admin/credentials.ts，这里只看凭据表长什么样。
setProviderKeys(accountId, ["sk-acme-1"]);

{
  const rows = credentialsOf(accountId);
  check("凭据表里有一条", rows.length === 1, JSON.stringify(rows));
  const row = rows[0];
  check("形态是 api_key", row?.kind === "api_key", String(row?.kind));
  check("名字是推理 Key", row?.label === "推理 Key", String(row?.label));
  check("id 是凭据在库里的地址", row?.id === openPlatformKeyId(accountId), String(row?.id));
  check("掩码有值", Boolean(row?.masked), String(row?.masked));
  check("指纹有值", Boolean(row?.fingerprint), String(row?.fingerprint));
  check("状态是能用的", row?.status === CredentialState.USABLE, String(row?.status));

  // 推理标记来自注册表：开放平台的 kind 登记了（"openai"，inferWith 是
  // api_key），所以那把 API key 就是推理凭据。
  const inferable = canInfer(kind, "api_key");
  check("注册表说这一类上游的推理凭据是 key", inferable === true, String(inferable));
  check("这一条是推理凭据", row?.inference === true, String(row?.inference));
  check(
    "推理凭据就是这一条",
    inferenceCredentialOf(accountId)?.id === row?.id,
    JSON.stringify(inferenceCredentialOf(accountId)?.id ?? null),
  );
}

section("清空 key");

setProviderKeys(accountId, [""]);

check("凭据表里没有行", credentialsOf(accountId).length === 0, JSON.stringify(credentialsOf(accountId)));
check("没有推理凭据", inferenceCredentialOf(accountId) === null, JSON.stringify(inferenceCredentialOf(accountId)));

section("再填一次，然后删账号");

setProviderKeys(accountId, ["sk-acme-3"]);

const deleted = deleteAccount(accountId);
check("删得掉", deleted.ok === true, deleted.message);
check("凭据没了", openPlatformKeyOf(accountId) === null, JSON.stringify(openPlatformKeyOf(accountId)));
check("账号行没了", provider(accountId) === null, accountId);
const row = store()
  .prepare("SELECT id FROM secrets WHERE id = ?")
  .get(openPlatformKeyId(accountId)) as { id?: string } | undefined;
check("secrets 表里没有孤儿", row === undefined, String(row?.id));

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
