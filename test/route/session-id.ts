// test/route/session-id.ts — 会话标识提取（lib/system/session-id.ts）的自测（全部离线）。
//
// 用例文件留在 test/route/ 是因为门禁任务（mise.toml 的 test:route:session-id）按这个
// 路径跑它 —— 按镜像规则该在 test/system/，挪过去要同时改门禁，留给主代理。
//
//   node --experimental-strip-types test/route/session-id.ts
//
// 覆盖：
//   1. 会话键提取：内置头逐个命中、优先级、SESSION_HEADER 追加不覆盖；
//   2. body 兜底：prompt_cache_key、metadata.user_id 两种形态；
//   3. 卫生判据：空、空白、超长、控制字符一律当没有。

import "../shared/data-dir-setup.ts";
import { configOverride, reloadConfig } from "../../lib/system/config.ts";
import { extractSessionKey, sessionHeaderNames, SESSION_HEADERS } from "../../lib/system/session-id.ts";
import type { Json } from "../../lib/core/json.ts";
import { check, section, finish } from "../shared/harness.ts";

/** 不带自定义头的提取（本文件前半段都跑在 SESSION_HEADER 为空的状态下）。 */
function clearSessionHeader(): void {
  configOverride("SESSION_HEADER", "");
  reloadConfig();
}

/** 提取的简写。 */
function extract(headers: Record<string, string>, body: Json = {}): { id: string; source: string } | null {
  return extractSessionKey(headers, body);
}

/* ------------------------------------------------------------------ *
 * 一、提取顺序
 * ------------------------------------------------------------------ */

section("提取顺序：内置头逐个命中");

const shapes: [string, string, string][] = [
  // 各家真实头形状各一条：名字 → 值 → 应报的 source
  ["x-claude-code-session-id", "cc-abc123", "header:x-claude-code-session-id"],
  ["session-id", "sid-001", "header:session-id"],
  ["session_id", "sid_002", "header:session_id"],
  ["x-session-id", "xs-003", "header:x-session-id"],
  ["x-session-affinity", "aff-004", "header:x-session-affinity"],
  ["x-client-request-id", "req-005", "header:x-client-request-id"],
];
for (const [name, value, source] of shapes) {
  const got = extract({ [name]: value });
  check(`${name} 命中并报对 source`, got !== null && got.id === value && got.source === source, JSON.stringify(got));
}

{
  // 多条同时存在：按内置表优先级命中第一个
  const got = extract({
    "x-client-request-id": "req-lowest",
    "x-session-id": "xs-middle",
    "x-claude-code-session-id": "cc-highest",
  });
  check("多条并存时按优先级命中第一个", got?.source === "header:x-claude-code-session-id", JSON.stringify(got));
}

/* ------------------------------------------------------------------ *
 * 二、SESSION_HEADER 追加在末尾
 * ------------------------------------------------------------------ */

section("SESSION_HEADER：追加，不覆盖");

{
  clearSessionHeader();
  configOverride("SESSION_HEADER", "x-my-session");
  reloadConfig();
  try {
    // 内置头存在时它不抢
    const withBuiltin = extract({ "session-id": "builtin", "x-my-session": "custom" });
    check("内置头存在时自定义头不抢", withBuiltin?.source === "header:session-id", JSON.stringify(withBuiltin));
    // 内置头都没有时才用它
    const onlyCustom = extract({ "x-my-session": "custom" });
    check("内置头都没有时用自定义头", onlyCustom?.source === "header:x-my-session", JSON.stringify(onlyCustom));
    // 逗号分隔的多个按顺序试
    configOverride("SESSION_HEADER", "x-first, x-second");
    reloadConfig();
    const two = extract({ "x-second": "second-value" });
    check("逗号分隔的多个按顺序试", two?.source === "header:x-second", JSON.stringify(two));
    // 内置表不被自定义头挤掉：报过的头名仍是七条内置在前
    const names = sessionHeaderNames();
    check(
      "自定义头追加在内置表末尾",
      names.length === SESSION_HEADERS.length + 2 &&
        names.slice(0, SESSION_HEADERS.length).join() === SESSION_HEADERS.join() &&
        names.slice(-2).join() === "x-first,x-second",
      names.join(","),
    );
  } finally {
    clearSessionHeader();
  }
}

/* ------------------------------------------------------------------ *
 * 三、body 兜底
 * ------------------------------------------------------------------ */

section("body 兜底");

{
  const a = extract({}, { prompt_cache_key: "pc-001" });
  check("prompt_cache_key 命中", a?.source === "body:prompt_cache_key" && a.id === "pc-001", JSON.stringify(a));
  // metadata.user_id 形态一：JSON 字符串，取里面的 session_id
  const b = extract({}, { metadata: { user_id: JSON.stringify({ session_id: "json-sess" }) } });
  check(
    "metadata.user_id（JSON 形态）取 session_id",
    b?.source === "body:metadata.user_id" && b.id === "json-sess",
    JSON.stringify(b),
  );
  // 形态二：老的 ..._session_<uuid>，取最后一段
  const c = extract({}, { metadata: { user_id: "user42_session_550e8400-e29b-41d4-a716-446655440000" } });
  check(
    "metadata.user_id（_session_ 形态）取最后一段",
    c?.source === "body:metadata.user_id" && c.id === "550e8400-e29b-41d4-a716-446655440000",
    JSON.stringify(c),
  );
  // 都没有 → 空
  const none = extract({}, { metadata: { user_id: "plain-user" } });
  check("认不出的 user_id 当没有", none === null, JSON.stringify(none));
  check("完全空的请求也是没有", extract({}, {}) === null);
}

/* ------------------------------------------------------------------ *
 * 四、卫生判据
 * ------------------------------------------------------------------ */

section("卫生判据：坏的值当没有，不 400 也不截断");

{
  const cases: [string, Record<string, string>][] = [
    ["空串", { "x-session-id": "" }],
    ["只有空白", { "x-session-id": "   \t " }],
    ["超过 256 字符", { "x-session-id": "x".repeat(257) }],
    ["含控制字符", { "x-session-id": "abc\r\nX-Injected: 1" }],
    ["含换行", { "x-session-id": "abc\nsecond" }],
  ];
  for (const [name, headers] of cases) {
    const got = extract(headers, { prompt_cache_key: "fallback-key" });
    check(`${name}：当没有，落到下一条（body 兜底）`, got?.source === "body:prompt_cache_key", JSON.stringify(got));
  }
  // 整条链上都是坏值 → null，不是 400 也不是截断后的半个 id
  const allBad = extract({ "x-session-id": "  " }, { prompt_cache_key: "" });
  check("全是坏值 → null", allBad === null, JSON.stringify(allBad));
}

finish();
