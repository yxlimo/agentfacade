// lib/admin/platform-state.ts — 薄再导出：平台状态判定已经搬到 lib/platform/platform-state.ts。
//
// 判定回答的是「这个平台现在能不能接请求」，问的人横跨路由、目录、面板与健康
// 检查，所以它不属于管理接口那一层（路由要反过来引 admin 就是这一战役要拆的
// 方向）。实现、状态词与判定顺序的理由都写在 lib/platform/platform-state.ts。
//
// 这一份只留给还按旧路径引的调用方；新代码引 ../platform/platform-state.ts。

export type { PlatformAvailability } from "../platform/platform-state.ts";
export { platformAvailabilities, platformAvailability } from "../platform/platform-state.ts";
export type { PlatformState } from "../platform/platform-state.ts";
export { accountRecoveryAtMs, declaredModels } from "../platform/platform-state.ts";
