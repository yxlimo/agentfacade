// e2e/fixtures/websearch-plugins/e2e-billing-probe/index.js
// E2E 合成计费探针插件（privacy:allow — 全部为编造的样例，无真实凭据/域名）。
// 放在 websearch-plugins/ 下随 panel-e2e-app.sh 拷进每轮 $DATA_DIR/plugins 播种，
// 默认 off；用例经 SetPluginState 启用后，用真宿主 → ListModels → 面板模型弹窗
// 这条链验插件 models() 报出的计费（billing.mode=multiplier, credits）与模态。
export const manifest = {
  id: "e2e-billing-probe",
  api: "^1",
  version: "1.0.0",
  label: "E2E 计费探针",
  platforms: [
    {
      kind: "e2e-billing-workbuddy",
      login: "none",
      inferWith: "apikey",
      policies: ["single"],
      defaultBaseUrl: "https://e2e-billing.example.com/v1",
      allowedHosts: ["e2e-billing.example.com"],
    },
  ],
};

// 形状对齐 workbuddy 插件 models() 的输出：credits 与 billing 同时发布，
// 宿主把 legacy credits 与 billing.credits 归一后透给面板。
export function models() {
  return [
    {
      id: "e2e-wb-0.69",
      displayName: "E2E 倍率模型",
      contextWindow: 200000,
      maxOutputTokens: 8192,
      credits: 0.69,
      billing: { mode: "multiplier", credits: 0.69 },
      modalitiesInput: ["text", "image"],
      modalitiesOutput: ["text"],
    },
    {
      id: "e2e-wb-unpriced",
      displayName: "E2E 无计费模型",
      contextWindow: 200000,
      maxOutputTokens: 8192,
      modalitiesInput: ["text"],
      modalitiesOutput: ["text"],
    },
  ];
}
