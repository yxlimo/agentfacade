// plugins/qoder-cn/index.js — Qoder（中国区）独立插件。
//
// 与 plugins/qoder（全球区）源自同一份实现，复制为本目录 impl.js（独立仓库根，
// 不再跨插件相对 import）；本插件只绑 platforms[0] 中国区平台行：端点表、模型
// 目录只走中国区，槽位由 host.platform()/ref 的平台面字段决定，不读 region。

import * as impl from "./impl.js";

export const manifest = {
  id: "qoder-cn",
  api: "^1",
  version: "1.1.0",
  platforms: [
    {
      // kind 全局唯一（宿主注册面契约）：与全球区 plugins/qoder 的 kind=qoder
      // 不能重名（同 manifest 内不得重复、跨插件注册冲突加载失败），故中国区
      // 条目用 kind=qoder-cn。TS kind.ts 两区同 kind=qoder 是旧注册模型口径，
      // 平台行 id 本就分 qoder / qoder-cn，此处与行 id 对齐。槽位判定只看
      // baseUrl/platformId/label 文本（impl platformSlotOf），不依赖 kind 字面。
      kind: "qoder-cn",
      label: "Qoder（中国区）",
      login: "device",
      inferWith: "session",
      policies: ["single", "fallback"],
      defaultBaseUrl: "https://gateway.qoder.com.cn",
      allowedHosts: [
        "qoder.cn",
        "openapi.qoder.com.cn",
        "gateway.qoder.com.cn",
      ],
    },
  ],
  configGroups: [{ prefix: "QODER_", group: "qoder" }],
};

export const __bindHost = impl.__bindHost;
export const health = impl.health;
export const quotaProbe = impl.quotaProbe;
export const credential = impl.credential;
export const refreshSession = impl.refreshSession;
export const models = impl.models;
export const forwardStream = impl.forwardStream;
export const __translateFrame = impl.__translateFrame;
export const forward = impl.forward;
export const loginFlow = impl.loginFlow;
export const startup = impl.startup;
export const benefits = impl.benefits;
