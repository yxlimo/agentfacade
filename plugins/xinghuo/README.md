# xinghuo 插件（独立仓库边界）

本目录是 `xinghuo` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

阶段2 空插件占位：讯飞星火在 TS 侧只有平台 id（`旧 TS 版/lib/xinghuo/index.ts:11`），
无自有 kind、登录链与额度插件，占位只导出 manifest 数据面，真实现留待后续单。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。

## 运行

```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/xinghuo test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行。

## host.config 覆盖键

本插件不发起任何 HTTP 请求（只导出 manifest 数据面，推理请求由宿主按平台行
`kind=openai` 直通），没有可覆盖的端点配置键。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 只含 `id`/`api`/`version`（无注册面：
  不声明 `platforms[]`/`kind`/`policies`/`quota`，label/login/inferWith/
  defaultBaseUrl/allowedHosts 在现行宿主结构里无顶层落点，TS 真值只留
  index.js 文件头出处表），宿主归一能力面为空，`loginFlow` / `quotaProbe` /
  `forward` 未导出（分发报 hook not found）。
- `fixtures/manifest.json`：manifest 期望值样本。
