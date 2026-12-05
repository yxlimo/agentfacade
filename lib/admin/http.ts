// lib/admin/http.ts — 薄再导出：面板的 HTTP 那一层已经搬到 lib/runtime/console.ts。
//
// 为什么还留着：config-cli.ts 从仓库根 import 这个路径（它只要副作用：把
// ADMIN_CORS_ORIGINS 这类设置问进快照）。那个文件不在本单的写域里，所以先留这一份
// 指过去，改完 config-cli.ts 的那一行就可以把这一份删掉。
//
// 新代码引 ../runtime/console.ts，别引这里。

export * from "../runtime/console.ts";
