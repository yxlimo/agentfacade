// 假上游的实现已经搬到 tools/fake-upstream.ts（产品工具 tools/probe.ts 要用它，
// 产品代码不该依赖 test/ 目录）。这里只做再导出，test/ 下的 import 路径不变。
export * from "../../tools/fake-upstream.ts";
