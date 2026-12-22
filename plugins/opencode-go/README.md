# opencode-go 插件（独立仓库边界）

本目录是 `opencode-go` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。

## 运行

```bash
```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/opencode-go test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock。

## host.config 覆盖键（生产默认值不变）

插件地址原本硬编码为生产地址；为了在插件自己的 e2e 里指向 `127.0.0.1` 假上游，
新增了以下 `host.config.get` 覆盖键（未设置或空串时落回生产默认值）：

| 配置键 | 生产默认值 |
| --- | --- |
| `OPENCODE_GO_DEVICE_CODE_URL` | `https://opencode.ai/console/auth/device/code` |
| `OPENCODE_GO_DEVICE_TOKEN_URL` | `https://opencode.ai/console/auth/device/token` |
| `OPENCODE_GO_STATUS_URL` | `https://opencode.ai/console/api/go/status` |

device/code 响应里的相对 `verification_uri` / `verification_uri_complete` 按
**配置后的** device/code 端点 origin 解析成绝对 URL（默认配置下仍是
`https://opencode.ai/...`）。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 面（quota 插件 id/baseUrls/label/fields、device
  登录、allowedHosts）与宿主归一能力面（`quota`、`login`）。
- `test/login.e2e.mjs`：device 授权 `begin` 请求形状与票据、相对授权链接绝对化、
  `poll` 单轮 pending → approved、RFC 8628 错误码映射（`slow_down` /
  `expired_token` / `access_denied`）、`commit` 落库与日志脱敏。
- `test/quota.e2e.mjs`：`quotaProbe` 三窗映射（`remainingPercent` / `resetsAt` 毫秒）、
  出站头（Bearer、`x-org-id`、UA）、`missing` / `unauthorized` / `blocked`
  （`required_scope`）/ `rate_limited`（`retry-after` → `recoverAt`）/ `unknown`、
  `orgId` 缺失不发请求、limit 0 跳窗、过期会话先 refresh 再探测与刷新失败、
  fetch 异常归 unknown 且日志不含 token。
- `fixtures/`：`device-code.json`、`token-approved.json`、`go-status.json` 业务样本
  （均为编造样例）。
