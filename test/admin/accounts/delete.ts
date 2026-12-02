// test/admin/accounts/delete.ts — 删账号要删干净（lib/admin/accounts/manage.ts 的
// deleteAccount）。
//
//   node --experimental-strip-types test/admin/accounts/delete.ts
//
// 离线：只碰自己的数据库，不问任何上游。
//
// 注销账号 = 彻底删除：账号行、它名下的凭据、旧位置的那些记录都跟着走，只有请求
// 日志与用量统计留着痕迹。这里查的就是「删干净」这件事：
//
//   1. 删掉一个账号：账号行没了，它自己的凭据没了，没留下别的记录
//   2. 别的账号的凭据不动（不连坐）
//   3. 冷却那行也跟着删：冷却按账号 id 认人，账号没了这一行就是孤儿

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../../shared/harness.ts";

// 临时目录走系统的 tmpdir：写死的 /tmp 在 Windows 上落到当前盘的根上，
// 而且两次运行会撞在同一个目录上。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "test-account-delete-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { addAccount, provider } = await import("../../../lib/platform/providers.ts");
// 删账号走 admin 层：凭据、旧位置的记录、快照里的那段，都在那边一起删。
const { deleteAccount } = await import("../../../lib/admin/accounts.ts");
const { setSecret, getSecret, listSecrets } = await import("../../../lib/store/index.ts");
const { listCooldowns, setCooldown } = await import("../../../lib/route/cooldown.ts");
const { ensureSimulatedPlatform } = await import("../../shared/simulated-platform.ts");
// 厂商那几行不再由代码补（平台行是用户在面板上自己建的）：这一节要用的行，
// 测试自己造一行。
const { insertVendorPlatform } = await import("../../shared/vendor-platform.ts");

ensureSimulatedPlatform("qoder");

console.log("");
console.log("删账号只删它自己那一份");

insertVendorPlatform("tokenrhythm");

{
  const one = addAccount({ platform: "tokenrhythm", alias: "租户 1" });
  const two = addAccount({ platform: "tokenrhythm", alias: "租户 2" });
  check("两个账号建出来了", Boolean(one.id && two.id) && one.id !== two.id, `${one.id} ${two.id}`);
  setSecret(`key:provider:${one.id}:account`, "account", { account: "acct-one", password: "pw", apiKey: "sk_tr_one" });
  setSecret(`key:provider:${two.id}:account`, "account", { account: "acct-two", password: "pw", apiKey: "sk_tr_two" });

  const result = deleteAccount(two.id!);
  check("删掉了", result.ok, result.message);
  check("账号行没了", provider(two.id!) === null);
  check("它自己的凭据没了", getSecret(`key:provider:${two.id}:account`) === null);
  check(
    "另一个账号的凭据还在，没被连坐",
    (getSecret<any>(`key:provider:${one.id}:account`)?.account ?? "") === "acct-one",
    JSON.stringify(getSecret(`key:provider:${one.id}:account`)),
  );
  check(
    "删号没有留下别的记录",
    listSecrets(`key:provider:${two.id}`).length === 0 && getSecret(`session:provider:${two.id}`) === null,
    JSON.stringify(listSecrets(`key:provider:${two.id}`).map((s) => s.id)),
  );
  deleteAccount(one.id!);
}

console.log("");
console.log("删账号要把冷却也删掉");

{
  // 冷却按账号 id 认人。账号删了这一行就是孤儿 —— 指着一个不存在的账号的额度，
  // 以后的统计与面板都要按 id 扫到它。
  const made = addAccount({ platform: "qoder", alias: "冷却过的账号" });
  const id = made.id!;
  setCooldown(id, Date.now() + 10 * 60_000, "quota");
  check(
    "冷却写进去了",
    listCooldowns().some((row) => row.providerId === id),
    JSON.stringify(listCooldowns().map((row) => row.providerId)),
  );

  const result = deleteAccount(id);
  check("账号删掉了", result.ok, result.message);
  check(
    "冷却也没了",
    !listCooldowns().some((row) => row.providerId === id),
    JSON.stringify(listCooldowns().map((row) => row.providerId)),
  );
}

finish();
