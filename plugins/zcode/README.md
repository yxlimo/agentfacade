# zcode 插件（独立仓库边界）

本目录是 `zcode` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩（唯一的静态守卫测试只读源码文本，用于迁移
  `cfg_number_defaults_real_plugins_test.go` 的 zcode 断言）。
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
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/zcode test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock。

## host.config 配置键（全部沿用既有键，生产默认值不变）

zcode 的地址与开关原本就经 `host.config.get` 现读，本单没有新增覆盖键：

| 配置键 | 默认值 | 用途 |
| --- | --- | --- |
| `ZCODE_BASE_URL` | `https://zcode.z.ai` | 唯一基址（模型/额度/领取/投放/登录/客户端配置） |
| `ZCODE_VERSION` | `4.2.0` | 模型头 `X-ZCode-App-Version` / UA |
| `ZCODE_CLAIM_APP_VERSION` | `4.2.0` | 平台 API/投放头版本与查询串 `app_version` |
| `ZCODE_CLIENT_LANGUAGE` | `zh-CN` | `X-Client-Language` |
| `ZCODE_PROVIDER` | `bigmodel` | 登录 init 的 `provider`（国内 BigModel 流程；显式设 `zai` 仍走 Z.ai） |
| `ZCODE_AUTO_CLAIM` | `true` | `jobs.run` 定时领取开关 |

e2e 用 `ZCODE_BASE_URL` 指向 `127.0.0.1` 假上游；未设置或空串时落回默认值。

## 对插件源码的最小修复（有意偏离原样）

宿主 `admin` 面按以下形状接线，原导出只有部分形状能到达；为了让导出能力在真实
调用链上可达，做了三处兼容性小改（不改生产语义）：

- `jobs` 数组挂上 `run` 自身属性（委托到 `jobs[0].run`），使宿主按 dotted hook
  `jobs.run` 分发可达。
- 手动领取与验证码配置收进导出的 `actions` 对象（`actions.claimStatus(host, ctx)`、
  `actions.claimManual(host, ctx, input)`），不再有裸导出；面板经宿主通用
  `InvokePluginAction` 按账号调用，`input` 为 `{offer, challenge}` 形状。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 全字段、宿主归一能力面
  含 `catalogRefresh` 目录能力与 `modelRefreshIntervalMs` / `manualModelRefreshDisabled` 的平台声明。
- `test/login.e2e.mjs`：浏览器登录 `begin`（init 请求形状、poll token 头、票据、
  默认 provider（bigmodel）、authorize_url 原样返回、相对/失败面）、`poll` pending →
  approved → `commit` 落库、
  `failed`/`expired`/ready 缺 token 映射、日志脱敏。
- `test/credential-models.e2e.mjs`：无状态 `catalogRefresh` 默认目录与按账号额度桶 capabilities
  过滤（跨账号不串权益）；`credential.test` 有效/过期/未登录与 `credential.refresh` 无刷新通道。
- `test/quota.e2e.mjs`：`quotaProbe` 额度桶视图与出站头、5 分钟缓存过期、
  `missing`、空桶未生效计划 `no_quota + recoverAt`、空桶 `no_quota` + 领取快照
  说明、401/403/500/业务码/坏 JSON、fetch 异常、`health` 两格。
- `test/forward.e2e.mjs`：非流式 `forward` 请求体（模型小写、默认
  `max_tokens`、三段 system、工具提示、thinking/output_config、metadata
  user_id、session 映射）、anthropic 直通与关思考写法、非 2xx/200 业务码
  `upstreamError`、401 重登与无会话提示、日志脱敏。
- `test/stream.e2e.mjs`：`::code-comment` 尾巴的 flush-held 六种收尾帧（含宿主
  `onStreamEnd` 的 EOF 收尾）、tool_use/thinking/signature/web_search/error/
  200 业务码帧与坏帧日志。
- `test/claims.e2e.mjs`：`jobs.run` 定时领取（投放 → 领取 → 快照、
  `claimedKeys` 防重、最高 priority 选择、`ZCODE_AUTO_CLAIM=false`、无会话、
  缺设备标识）、`actions.claimStatus`（无会话/投放与验证码配置/已领标记/401）、
  `actions.claimManual`（参数校验、`no_offer`、`claimed` 两套记忆与重复
  领取、`captcha_rejected`/终态码/401）。
- `test/defaults.e2e.mjs`：`cfgNumber` 空串回落默认值的静态守卫迁移 +
  `ZCODE_PROVIDER` 空串回落默认 `bigmodel` 与显式 `zai` 覆盖。
- `fixtures/`：`manifest.json`、`balance-ok.json`、`anthropic-message.json`、
  `touch-deliveries.json`（均为编造样例）。
