# AgentFacade 插件：Qoder（全球区）

这是一个独立插件仓库根（`plugins/qoder`），入口是 `index.js`。manifest 只声明一个
平台条目（kind `qoder`，全球区）；条目无 region 字段，端点与模型目录只走全球区，
槽位由平台面字段（baseUrl/platformId/label）判定，不读请求里的 region。

## 测试

测试用宿主的 `agentfacade-plugin-test` 运行器在**真实 `pluginrt` / moejs 运行时**里
加载本插件，Node 只负责编排和断言：

- `test/harness.mjs` 从 `agentfacade-plugin-test-sdk` 包引入
  `startPluginTest` / `startFakeUpstream`（package.json 的 devDependency）；
- 测试不 `import` 插件源码到 Node，也不手写 host 桩；插件所有 hook 都由运行器在 Go
  宿主进程里执行；
- 所有上游请求打到 `127.0.0.1` 的本地假上游（测试模式打开 `AllowInternal`），
  不访问外网。

运行：

```bash
npm test                     # 等价于 node --test test/*.e2e.mjs
# 或从宿主仓库根：
node --test plugins/qoder/test/*.e2e.mjs
```

运行器查找顺序见 `docs/architecture/plugin-testing.md`：优先
`AGENTFACADE_PLUGIN_TEST_BIN`，其次仓库根的 `go/bin/agentfacade-plugin-test`，否则
fallback 到 `go run ./cmd/agentfacade-plugin-test`。构建好的二进制可以直接：

```bash
AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test npm test
```

## 配置覆写键（测试用）

本地假上游通过 `host.config` 的 base URL 覆写键接入，默认值不变：

| 键 | 默认 |
| --- | --- |
| `QODER_GLOBAL_OPENAPI_BASE` | `https://openapi.qoder.sh` |
| `QODER_GLOBAL_LEGACY_BASE` | `https://api2.qoder.sh` |

其它测试用节奏键（生产已有）：`QODER_POLL_TIMEOUT_MS`、`QODER_SKIP_QUEUE_WAIT`、
`QODER_LEGACY_RETRY_MS`。测试文件包括：

- `test/manifest.e2e.mjs`：manifest、allowlist、能力面、无状态 `catalogRefresh` 静态模型目录；
- `test/login.e2e.mjs`：设备登录 `begin → poll → commit`、cfgNumber 默认值；
- `test/quota.e2e.mjs`：`health` / `quotaProbe` / `credential`、缺失与 401 路径；
- `test/forward.e2e.mjs`：`forward` 与 `forwardStream`（排队、无额度、错误、脱敏）。
