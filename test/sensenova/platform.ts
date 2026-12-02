// test/sensenova/platform.ts — SenseNova 的地址：查询参数怎么拼。
//
//   node --experimental-strip-types test/sensenova/platform.ts
//
// 离线：不发任何请求。

import "../shared/data-dir-setup.ts";
import { withQuery } from "../../lib/sensenova/platform.ts";
import { check, finish } from "../shared/harness.ts";

console.log("");
console.log("地址");

check("查询参数拼上了", withQuery("https://x.cn/a", { page_size: 5 }) === "https://x.cn/a?page_size=5");
check("空的值不拼", withQuery("https://x.cn/a", { page_size: undefined }) === "https://x.cn/a");
check("已有的问号后面用 &", withQuery("https://x.cn/a?b=1", { c: 2 }) === "https://x.cn/a?b=1&c=2");
check("值要转义", withQuery("https://x.cn/a", { q: "a b" }) === "https://x.cn/a?q=a%20b");

finish();
