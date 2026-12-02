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

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
