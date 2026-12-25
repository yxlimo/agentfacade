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
  label: "Qoder（中国区）",
  platforms: [
    {
      // kind 全局唯一（宿主注册面契约）：与全球区 plugins/qoder 的 kind=qoder
      // 不能重名（同 manifest 内不得重复、跨插件注册冲突加载失败），故中国区
      // 条目用 kind=qoder-cn。TS kind.ts 两区同 kind=qoder 是旧注册模型口径，
      // 平台行 id 本就分 qoder / qoder-cn，此处与行 id 对齐。槽位判定只看
      // baseUrl/platformId/label 文本（impl platformSlotOf），不依赖 kind 字面。
      kind: "qoder-cn",
      login: "device",
      inferWith: "session",
      policies: ["single", "fallback"],
      defaultBaseUrl: "https://gateway.qoder.com.cn",
      // 静态代码目录：宿主按此间隔调用 catalogRefresh；面板不显示手动刷新按钮。
      modelRefreshIntervalMs: 1800000,
      manualModelRefreshDisabled: true,
      allowedHosts: [
        "qoder.cn",
        "openapi.qoder.com.cn",
        "gateway.qoder.com.cn",
      ],
    },
  ],
  configGroups: [{ prefix: "QODER_", group: "qoder" }],
  configFields: [
    {
      key: "QODER_LEGACY_RETRY_MS",
      label: "排队重试间隔",
      type: "number",
      fallback: "10000",
      description: "Qoder 旧协议排队后隔多久重试（秒）",
      unit: "milliseconds",
    },
    {
      key: "QODER_SKIP_QUEUE_WAIT",
      label: "排队时不等待",
      type: "boolean",
      fallback: "false",
      description: "开着时排队不等待，直接交给下一个目标。关着时先等一次再放弃",
    },
    { key: "QODER_CN_OPENAPI_BASE", label: "中国区 OpenAPI 地址", type: "string" },
    { key: "QODER_GLOBAL_OPENAPI_BASE", label: "全球区 OpenAPI 地址", type: "string" },
    { key: "QODER_CN_INFER_BASE", label: "中国区推理地址", type: "string" },
    { key: "QODER_GLOBAL_LEGACY_BASE", label: "全球区推理地址", type: "string" },
    { key: "QODER_USER_AGENT", label: "User-Agent", type: "string" },
    { key: "QODER_REFRESH_BUFFER_MS", label: "会话刷新提前量", type: "number", fallback: "86400000", unit: "milliseconds" },
    { key: "QODER_EFFORT_TIERS", label: "思考档位", type: "string" },
    { key: "QODER_ACCOUNT_NAME", label: "账号名", type: "string" },
    { key: "QODER_USER_TYPE", label: "用户类型", type: "string", fallback: "personal_professional_trial" },
    { key: "QODER_POLL_INTERVAL_MS", label: "轮询间隔", type: "number", fallback: "1000", unit: "milliseconds" },
    { key: "QODER_POLL_TIMEOUT_MS", label: "轮询超时", type: "number", fallback: "300000", unit: "milliseconds" },
  ],
};

export const __bindHost = impl.__bindHost;
export const health = impl.health;
export const quotaProbe = impl.quotaProbe;
export const credential = impl.credential;
export const refreshSession = impl.refreshSession;
export const catalogRefresh = impl.catalogRefresh;
export const forwardStream = impl.forwardStream;
export const __translateFrame = impl.__translateFrame;
export const forward = impl.forward;
export const loginFlow = impl.loginFlow;
export const startup = impl.startup;
export const benefits = impl.benefits;
