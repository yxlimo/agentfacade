// plugins/xinghuo/index.js — 讯飞星火占位插件（阶段2 空插件占位）。
//
// TS 现状（只读对照）：旧 TS 版/lib/xinghuo/index.ts 只有 id（:11
// xinghuoPlugin.id="xinghuo"），apply 不登记任何钩子 —— kind `openai`
// 的平台行由用户自建，地址/key/目录全是数据，不带 kind、不带登录链、
// 不带额度插件（index.ts:3-7 文件头）。没声明就是没有：本占位只导出
// manifest 数据面，钩子一概不导出（缺省即没有，方案 §3）。真实现留到
// 后续单（额度面/凭据段届时按 TS account.ts/config.ts 平移）。
//
// manifest 真值出处（与 TS 核对）：
//   id             "xinghuo"   — 旧 TS 版/lib/xinghuo/index.ts:11
//   label          "讯飞星火"  — 同上文件头 :1（TS 无 ProviderKind.label，
//                                取文件头厂商名；无独立 label 真值，见报告偏离条）
//   login          "api_key"   — 旧 TS 版/lib/kinds/compatible-platform.ts:166
//                                （openPlatformDeclaration.login，xinghuo 走此工厂）
//   inferWith      "api_key"   — 同上 :168（推理 key 存 key:provider:<id>:account
//                                的 apiKey 段，account.ts:20,38-40）
//   defaultBaseUrl "https://maas-api.cn-huabei-1.xf-yun.com/v2"
//                              — 旧 TS 版/lib/xinghuo/config.ts:7
//                                XINGHUO_INFER_BASE（/chat/completions 由工厂接）
//   allowedHosts   ["maas-api.cn-huabei-1.xf-yun.com"]
//                              — 上一行 URL 的 origin host（推理唯一请求域）
//   kind           不导出       — TS 无自有 kind，缺省走 openai（index.ts:3、
//                                platform-catalog.ts 厂商五家退场说明）
//   policies       不填         — openPlatformDeclaration 无 policies 声明
//   configGroups   不填         — TS xinghuo 无 config-group.ts
export const manifest = {
  id: "xinghuo",
  api: "^1",
  version: "1.1.0",
  // 注册面数组化后：无自有 kind 的占位不声明任何注册面（见下）。
  // 无自有 kind、无任何钩子：不声明 platforms[]（宿主契约：platforms 条目
  // 必带 kind，无平台行可注册）、无 quota 面。label/login/inferWith/
  // defaultBaseUrl/allowedHosts 在现行宿主 Manifest 结构里没有顶层落点
  // （纯 quota 插件的 inferWith/allowedHosts 归 quota 面，本占位无 quota），
  // 其 TS 真值只留文件头出处表，不再以死字段形式留在 manifest 里误导。
};
