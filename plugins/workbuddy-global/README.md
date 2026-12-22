# AgentFacade 插件：WorkBuddy（国际区）

这是一个独立插件仓库根（`plugins/workbuddy-global`），入口是 `index.js`，实现在同目录的
`impl.js`（与 `plugins/workbuddy-cn` 同源复制，不跨插件相对 import）。manifest 固定区域为
`global`（端点、会话 region、模型目录只走国际区，不读账号/请求里的 region）。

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
node --test plugins/workbuddy-global/test/*.e2e.mjs
```

运行器查找顺序见 `docs/architecture/plugin-testing.md`：优先
`AGENTFACADE_PLUGIN_TEST_BIN`，其次仓库根的 `go/bin/agentfacade-plugin-test`，否则
fallback 到 `go run ./cmd/agentfacade-plugin-test`。构建好的二进制可以直接：

```bash
AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test npm test
```

## 配置覆写键（测试用）

本地假上游通过 `host.config` 的既有覆盖键接入，默认值不变：

| 键 | 默认 | 用途 |
| --- | --- | --- |
| `WORKBUDDY_GLOBAL_BASE` | `https://www.workbuddy.ai` | 国际区登录 / 刷新端点根 |
| `WORKBUDDY_GLOBAL_ORIGIN` | `https://www.codebuddy.ai` | 国际区 origin |
| `WORKBUDDY_CN_BASE` | `https://www.workbuddy.cn` | 中国区端点根（global 插件不读） |
| `WORKBUDDY_CN_ORIGIN` | `https://www.codebuddy.cn` | 中国区 origin（global 插件不读） |
| `WORKBUDDY_CHAT_BASE` | 空（走会话域名 / 区域默认域） | 聊天、账本、目录抓取的统一基址 |
| `WORKBUDDY_VERSION` | `5.8.3` | 桌面端版本号（UA 与 `X-IDE-Version`） |
| `WORKBUDDY_AUTH_PLATFORM` | `workbuddy` | 登录 start 的 `platform` 参数 |
| `WORKBUDDY_LOGIN_POLL_MS` | `3000` | 每轮登录 poll 前的等待（真实 `host.sleep`） |
| `WORKBUDDY_LOGIN_TIMEOUT_MS` | `600000` | 登录票据有效期（10 分钟） |
| `WORKBUDDY_REFRESH_BUFFER_MS` | `86400000` | 距过期多久内触发刷新（24 小时） |
| `WORKBUDDY_CATALOG_TTL_MS` | `172800000` | 目录缓存 TTL（48 小时） |

`cfgNumber` 对空串/非法值回落代码默认值（不是 `Number("") === 0`）。测试文件包括：

- `test/manifest.e2e.mjs`：manifest、allowlist、能力面、global 无中国区兜底表、独立仓库根
  不跨插件 import 的静态守卫；
- `test/login.e2e.mjs`：浏览器登录 `begin → poll pending（host.sleep）→ approved → commit`、
  `expired` / `failed` / 错误脱敏、默认超时回落、区域固定为 global；
- `test/quota.e2e.mjs`：`health` / `quotaProbe` / `credential`（ok、missing、unauthorized、
  no_quota、unknown）、日志不含 token；
- `test/refresh.e2e.mjs`：`refreshSession`（新鲜跳过、轮换落库、401/500 拒绝、缺 token、
  无会话）、日志不含 token；
- `test/catalog.e2e.mjs`：`catalogRefresh` 远程目录解析/裁剪/TTL/force、global 发布抓取结果、
  `startup.ensure` 目录水合、`startup.describe`；
- `test/benefits.e2e.mjs`：`benefits` 签到与成长中心、`startup.ensure` 浏览器登录落库、
  `startup.afterLogin`（目录刷新 + 签到）；
- `test/forward.e2e.mjs`：`forward` 成功请求形状、身份重写、effort 钳制、工具门、
  重试/错误、200 业务信封（非流折叠与流式首帧 `KError`）、`forwardStream` 思考/工具/usage
  帧、日志脱敏。
