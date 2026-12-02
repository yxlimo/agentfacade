// test/intern-ai/platform.ts — 书生·端砚的控制台：请求头与地址怎么拼。
//
//   node --experimental-strip-types test/intern-ai/platform.ts
//
// 离线：只调纯函数，不碰网关。

import "../shared/data-dir-setup.ts";
import { consoleAuthHeaders, withQuery } from "../../lib/intern-ai/platform.ts";
import { check, finish, section } from "../shared/harness.ts";

section("控制台的请求头");

const authHeaders = consoleAuthHeaders("tok", { token: "tok", ssoUid: "100000001", obtainedAtMs: 0, username: "" });
check("控制台要带 Bearer", authHeaders.Authorization === "Bearer tok");
check("控制台还要带 cookie", authHeaders.Cookie === "uaa-token=tok; ssouid=100000001", authHeaders.Cookie);
check("没有会话就只带 Bearer", Object.keys(consoleAuthHeaders("tok")).length === 1);

section("地址");

check("查询参数拼上了", withQuery("https://x.cn/a", { page: 5 }) === "https://x.cn/a?page=5");
check("空的值不拼", withQuery("https://x.cn/a", { page: undefined }) === "https://x.cn/a");
check("已有的问号后面用 &", withQuery("https://x.cn/a?b=1", { c: 2 }) === "https://x.cn/a?b=1&c=2");
check("值要转义", withQuery("https://x.cn/a", { q: "a b" }) === "https://x.cn/a?q=a%20b");

finish();
