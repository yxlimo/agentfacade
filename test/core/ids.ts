// test/core/ids.ts — 生成的 id 是 uuid v7 的十六进制形。
//
//   node --experimental-strip-types test/core/ids.ts
//
// 离线：不连任何上游。
//
// 上游的客户端自己会校验这个形状：32 位十六进制，第 13 位是 7（版本号），
// 第 17 位是 8/9/a/b（变体位）。形状不对，上游会拒。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../shared/harness.ts";

process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ids-check-"));

const { uuidv7Hex } = await import("../../lib/core/ids.ts");

const hex = uuidv7Hex();
check("the id is 32 hexadecimal characters", /^[0-9a-f]{32}$/.test(hex), hex);
check(
  "the id has the shape the client checks",
  /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(hex),
  hex,
);
check("two ids are not the same", uuidv7Hex() !== hex);

finish();
