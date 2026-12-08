// test/core/stream-limits.ts — 闸门上限只有一个家，三层读到的是同一个数。
//
//   node --experimental-strip-types test/core/stream-limits.ts
//
// 离线：只 import 三个模块，不起服务、不连任何上游、不监听端口。
//
// 这个数（STREAM_LIMIT_MAX_MS）原来住在 lib/upstream/forward/stream-limits.ts，可它有三个
// 读者：两道闸（router）、面板的写入路径（admin）、下层的 fetch 超时（core）。
// 后两个为了一个常量引 router，方向是反的 —— 所以它搬进了 lib/core/stream-limits.ts。
// 这一条盯住搬家之后三件事：
//
//   1. 值没变（600000，今天在用的那个数）；
//   2. router 那一层是从 core 引的、不是又抄了一份（同一个绑定，值必然相等）；
//   3. fetch 层推导出来的那个超时是按**这个**常量算的（换成另一份数就会对不上）。

// 第一个 static import：数据目录先指到临时目录（仓库里每个用例的规矩，见 data-dir-setup.ts）。
import "../shared/data-dir-setup.ts";

import { check, section, finish } from "../shared/harness.ts";
import { STREAM_LIMIT_MAX_MS as CORE_MAX_MS } from "../../lib/core/stream-limits.ts";
import { STREAM_LIMIT_MAX_MS as ROUTER_MAX_MS, clampStreamLimit } from "../../lib/upstream/forward/stream-limits.ts";
import { FETCH_BODY_TIMEOUT_MS } from "../../lib/core/fetch-dispatcher.ts";

/** 今天在用的那个上限（毫秒）。改它是一次有意的决定，这条要跟着改。 */
const TODAY_MS = 600_000;

section("上限只有一个家：lib/core/stream-limits.ts");

check("值还是今天这个", CORE_MAX_MS === TODAY_MS, String(CORE_MAX_MS));
check(
  "router 那一层引的是同一个数（不是抄一份）",
  ROUTER_MAX_MS === CORE_MAX_MS,
  `${ROUTER_MAX_MS} vs ${CORE_MAX_MS}`,
);
// core 是叶子：它谁也不引，所以 admin 与 bot 都能读它而不经过 router。
check(
  "core 那一份自己就是上限：夹取用的正是它",
  clampStreamLimit(CORE_MAX_MS + 1) === CORE_MAX_MS && clampStreamLimit(CORE_MAX_MS) === CORE_MAX_MS,
  `${clampStreamLimit(CORE_MAX_MS + 1)}`,
);

section("fetch 层是按这个常量推导的");

check(
  "下层超时 = 上限 × 1.5（换一份常量这里就会对不上）",
  FETCH_BODY_TIMEOUT_MS === Math.ceil(CORE_MAX_MS * 1.5),
  `${FETCH_BODY_TIMEOUT_MS} vs ${Math.ceil(CORE_MAX_MS * 1.5)}`,
);
check(
  "下层严格大于上限（顺序对，客户端才收到我们那句话）",
  FETCH_BODY_TIMEOUT_MS > CORE_MAX_MS,
  `${FETCH_BODY_TIMEOUT_MS} vs ${CORE_MAX_MS}`,
);

finish();
