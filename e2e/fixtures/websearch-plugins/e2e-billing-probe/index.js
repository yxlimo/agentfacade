// e2e/fixtures/websearch-plugins/e2e-billing-probe/index.js
// E2E 合成计费探针插件（privacy:allow — 全部为编造的样例，无真实凭据/域名）。
// 放在 websearch-plugins/ 下随 panel-e2e-app.sh 拷进每轮 $DATA_DIR/plugins 播种，
// 默认 off；用例经 SetPluginState 启用、RefreshPlatformModels 手动刷新后，走真宿主
// → ListModels → 面板模型弹窗这条链验插件 catalogRefresh 报出的计费
// （billing.mode=multiplier, credits）与模态。
export const manifest = {
  id: 'e2e-billing-probe',
  api: '^1',
  version: '1.0.0',
  label: 'E2E 计费探针',
  platforms: [
    {
      kind: 'e2e-billing-workbuddy',
      login: 'none',
      inferWith: 'apikey',
      policies: ['single'],
      defaultBaseUrl: 'https://e2e-billing.example.com/v1', // privacy:allow — 合成域名
      allowedHosts: ['e2e-billing.example.com'], // privacy:allow — 合成域名
    },
  ],
};

// 无状态：宿主以 catalogRefresh(ctx, input) 调用并把结果存进内存目录；不再导出 models 钩子。
export async function catalogRefresh(ctx, input) {
  void ctx;
  void input;
  return [
    {
      id: 'e2e-wb-0.69',
      displayName: 'E2E 倍率模型',
      contextWindow: 200000,
      maxOutputTokens: 8192,
      credits: 0.69,
      billing: { mode: 'multiplier', credits: 0.69 },
      modalitiesInput: ['text', 'image'],
      modalitiesOutput: ['text'],
    },
    {
      id: 'e2e-wb-unpriced',
      displayName: 'E2E 无计费模型',
      contextWindow: 200000,
      maxOutputTokens: 8192,
      modalitiesInput: ['text'],
      modalitiesOutput: ['text'],
    },
  ];
}
