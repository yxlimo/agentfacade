// test/intern-ai/keys.ts — 书生·端砚的 key：创建与列表两种形状。
//
//   node --experimental-strip-types test/intern-ai/keys.ts
//
// 离线：只调纯函数，不碰网关。

import "../shared/data-dir-setup.ts";
import { parseDiscoveryKey } from "../../lib/intern-ai/keys.ts";
import { check, finish, section } from "../shared/harness.ts";

section("key");

const dKey = parseDiscoveryKey({
  id: "ak_TESTONLY000000000000000000",
  name: "pi",
  masked_key: "sk-...0000",
  status: "active",
  created_at: "2026-01-01T00:00:00.000Z",
  last_used_at: "2026-01-01T00:00:01.000Z",
});
check("Discovery key 的 id 读到了", dKey.id === "ak_TESTONLY000000000000000000");
check("Discovery key 的名字读到了", dKey.name === "pi");
check("Discovery key 的掩码读到了", dKey.maskedKey === "sk-...0000");
check("Discovery key 的状态读到了", dKey.status === "active");
check("Discovery key 的时间读到了", dKey.createdAt === "2026-01-01T00:00:00.000Z");
check("列表里没有完整的 key", dKey.plainKey === undefined);
const createdKey = parseDiscoveryKey({
  id: "ak_TESTONLY111111111111111111",
  name: "test-key",
  key: "sk-fullvalue",
  masked_key: "sk-...1111",
  status: "active",
});
check("创建的回答里带着完整的 key", createdKey.plainKey === "sk-fullvalue");
check("创建的回答里 id 也在", createdKey.id === "ak_TESTONLY111111111111111111");

finish();
