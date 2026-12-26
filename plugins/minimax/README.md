# minimax 插件（独立仓库边界）

本目录是 `minimax` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`test/fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

MiniMax Code 插件（TS 平移源：`旧 TS 版/lib/minimax/`）：`kind=minimax`、
设备码登录（`login=device`）、推理凭据即会话（`inferWith=session`）、
`policies=["single","fallback"]`；导出 `manifest` / `catalogRefresh` / `loginFlow` /
`quotaProbe` / `health` / `credential` / `startup` / `handle` /
`benefits`，能力面为 `handle` / `quota` / `credential` / `login` / `models` /
`benefits`。请求入口 `handle(ctx, call)`（ctx 在前、call 在后）经全局 `fetch`
发上游并把标准 `Response` 原样交回宿主；manifest 平台条目声明上游方言
`dialect: "anthropic"`。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。
- 文件布局：`index.js`（插件入口）、`package.json`（`npm test` 脚本与 SDK
  devDependency）、`test/harness.mjs`（SDK 薄封装）、`test/*.e2e.mjs`（真实运行时
  e2e 用例）、`test/fixtures/`（编造的上游响应样本）。

## 运行

```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/minimax test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock；插件在真实 Go `pluginrt` / moejs 运行时里执行，Node 只做编排
与断言。

## host.config 覆盖键（生产默认值不变）

为了在插件自己的 e2e 里把上游指向 `127.0.0.1` 假上游，插件在调用时经
`host.config.get` 读取以下 base URL 覆盖键（未设置/空串回落表内默认值）：

| 配置键 | 生产默认值（cn 区） |
| --- | --- |
| `MINIMAX_API_BASE` | 共享回退，无自有默认；命中时作为其它 base 键的 host 来源 |
| `MINIMAX_AGENT_BASE` | `https://agent.minimax.cn`（en 区 `https://agent.minimax.io`） |
| `MINIMAX_WEB_BASE` | `https://www.minimaxi.com`（en 区 `https://www.minimax.io`） |
| `MINIMAX_BASE_URL` | `https://agent.minimax.cn/mavis/api/v1/llm/v1`（en 区 `https://agent.minimax.io/mavis/api/v1/llm/v1`） |
| `MINIMAX_OAUTH_ORIGIN` | `https://account.minimax.cn`（en 区 `https://account.minimax.io`） |
| `MINIMAX_PUBLIC_GATEWAY` | `https://agent.minimaxi.com`（en 区 `https://agent.minimax.io`） |

其它生产配置键（非 base URL）：`MINIMAX_REGION`、`MINIMAX_CLIENT_ID`、
`MINIMAX_AUDIENCE`、`MINIMAX_SCOPES`、`MINIMAX_APP_VERSION`、`MINIMAX_USER_AGENT`、
`MINIMAX_OS_NAME`、`MINIMAX_ANTHROPIC_VERSION`、`MINIMAX_ATTRIBUTION_HEADERS`。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 面（`platforms[0]` 条目的
  `kind`/`login=device`/`inferWith=session`/`policies`/`defaultBaseUrl`/
  `allowedHosts`/`modelRefreshIntervalMs`/`manualModelRefreshDisabled`、
  顶层无单值注册面、`configGroups`、不声明 `quota` 块）与
  能力面；`catalogRefresh` 无状态静态目录（MiniMax-M3 / MiniMax-M3.1-Flash）。
- `test/login.e2e.mjs`：设备码登录 `begin → poll pending → poll approved → commit`
  落库；`slow_down` 的单轮 `host.sleep` 语义；`denied`/`expired` 映射；上游拒绝
  错误；`MINIMAX_OAUTH_ORIGIN` 尾部斜杠与空串回落。
- `test/quota.e2e.mjs`：`quotaProbe` 的 balance + tokenPlan 视图与签名请求头
  （`yy`/`x-timestamp`/`x-signature`）；耗尽 → `no_quota`；无会话 `missing`；
  401 → `unauthorized` 与过期会话刷新；`health` / `credential` / `startup` 面。
- `test/benefits.e2e.mjs`：签到领取与已签到；配置空串回落代码默认。
- `test/forward.e2e.mjs`：`handle(ctx, call)` 的 Anthropic 目标请求体、
  上游 `Response` 直通（状态/头/正文）、流式 SSE 字节流直通、401 拒绝重登、无会话报错。
- `fixtures/`：`quota.json`、`quota_exhausted.json`、`login.json`、
  `benefits.json`、`forward_message.json`、`forward_stream.sse`（全部为编造样本）。
