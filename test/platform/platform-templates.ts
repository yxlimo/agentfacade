// test/platform/platform-templates.ts — 代码里的平台模板名单（lib/platform/platform-templates.ts）。
//
//   node --experimental-strip-types test/platform/platform-templates.ts
//
// 离线：临时数据目录，不发请求，不碰真凭据。
//
// 被测的是 lib/platform/platform-templates.ts 的 PLATFORMS：平台全在表里了，这张名单
// 现在是空的（留着的理由只是 import：还有地方 import 它）。名单为空意味着「只有代码、
// 没有行」那一族一个都没有 —— 面板上列出来的每一个平台都能在表里找到自己那一行。
//
// 归位说明：这条断言原来在 test/platform/open-platform-admin.ts 的 from_row 那一节，
// 那一节的主体是面板接口（lib/admin/service.ts），归那个域；PLATFORMS 本身的主体是
// 这一层，按主体挪到这里。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, section, finish } from "../shared/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "platform-templates-"));
process.env.FACADE_DATA_DIR = tmp;

const { PLATFORMS } = await import("../../lib/platform/platform-templates.ts");

/** 能打印的形状：proto 里有 int64，JSON.stringify 碰到 BigInt 会抛。 */
function show(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? Number(v) : v));
}

section("代码里的模板名单");

check("代码里的模板名单是空的", PLATFORMS.length === 0, show(PLATFORMS.map((p) => p.id)));

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(tmp, { recursive: true, force: true });

finish();
