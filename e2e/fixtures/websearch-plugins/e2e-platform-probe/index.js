// e2e/fixtures/websearch-plugins/e2e-platform-probe/index.js
// T3 E2E 合成插件（privacy:allow — 全部为编造的样例，无真实凭据/域名）。
// 放在 websearch-plugins/ 下是因为 panel-e2e-app.sh 把整目录拷进本轮
// $DATA_DIR/plugins 播种（插件扫描只认启动时的数据目录），这里随整目录进来，
// 不需要改启动脚本。默认登记态 off；用例经 SetPluginState 启用后验证：
//   · manifest.platforms[] 两个条目各自成为一个可选平台 kind；
//   · mcps[] / webProviders[] 多条目不让宿主拒收整个插件；
//   · 停用后这两个 kind 从 ListPlatformKinds 消失，已建平台行不被删改。
export const manifest = {
  id: "e2e-platform-probe",
  api: "^1",
  version: "1.0.0",
  label: "E2E 多平台探针",
  platforms: [
    {
      kind: "e2e-probe-alpha",
      label: "E2E 探针甲平台",
      login: "none",
      inferWith: "apikey",
      policies: ["single"],
      defaultBaseUrl: "https://e2e-probe-alpha.example.com/v1",
      allowedHosts: ["e2e-probe-alpha.example.com"],
    },
    {
      kind: "e2e-probe-beta",
      label: "E2E 探针乙平台",
      login: "none",
      inferWith: "apikey",
      policies: ["single", "fallback"],
      defaultBaseUrl: "https://e2e-probe-beta.example.com/v1",
      allowedHosts: ["e2e-probe-beta.example.com"],
    },
  ],
  mcps: [
    { id: "e2e-probe-mcp-alpha", label: "E2E 探针 MCP 甲" },
    { id: "e2e-probe-mcp-beta", label: "E2E 探针 MCP 乙" },
  ],
  webProviders: [
    // privacy:allow — 合成 example.com 值，只满足宿主对 allowedHosts 的必填校验；search 不真访问外网。
    { id: "e2eprobealpha", label: "E2E Probe Alpha", allowedHosts: ["e2e-probe-alpha.example.com"] },
    { id: "e2eprobebeta", label: "E2E Probe Beta", allowedHosts: ["e2e-probe-beta.example.com"] },
  ],
};

// manifest.webProviders 非空时宿主要求同名导出 webSearch 且带可调用的 search，
// 缺它插件以 failed 登记、永不到 active，platforms[] kind 也不会出现。
export const webSearch = {
  async search() {
    return { results: [] };
  },
};
