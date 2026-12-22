# intern-ai 插件（独立仓库边界）

本目录是 `intern-ai` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`test/fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

书生·端砚额度插件（TS 平移源：`旧 TS 版/lib/intern-ai/`）：token 回填登录
（`login=token`）、推理凭据为 `api_key`（`inferWith=api_key`）、`quota` 声明
`intern-ai-credits`（墨点余额 + 5h/7d 窗口 + 批次）。导出 `manifest` /
`loginFlow` / `quotaProbe`，能力面为 `quota` / `login`；不导出 `forward` /
`credential` / `models` / `benefits`。

## 边界

- 插件代码只在 Go 宿主进程的 moejs 运行时里执行；Node 测试**不 import**
  `index.js`，也不手写 `host` 桩。
- 测试只依赖测试包 `agentfacade-plugin-test-sdk`：`test/harness.mjs` 按包名导入，
  `package.json` 声明为 devDependency；不在插件里写宿主源码相对路径。独立仓库安装
  该包并设置 `AGENTFACADE_PLUGIN_TEST_BIN=/path/to/agentfacade-plugin-test`。
- 测试不跨插件相对 import，不访问外网；假上游全部监听 `127.0.0.1`。
- 文件布局：`index.js`（插件入口）、`package.json`（`npm test` 脚本与 SDK
  devDependency）、`test/harness.mjs`（SDK 薄封装）、`test/*.e2e.mjs`（真实运行时
  e2e 用例）、`test/fixtures/`（编造的上游响应样本与一次性 RSA 密钥对）。

## 运行

```bash
# 在宿主仓库根先构建运行器（可选；SDK 也会 fallback 到 go run）
cd go
CGO_ENABLED=0 go build -o /tmp/agentfacade-plugin-test ./cmd/agentfacade-plugin-test
cd ..
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/intern-ai test
```

`npm test` 即 `node --test test/*.e2e.mjs`，全部离线运行，用临时数据目录与内存
store/config/clock；插件在真实 Go `pluginrt` / moejs 运行时里执行，Node 只做编排
与断言。

## host.config 覆盖键（生产默认值不变）

为了在插件自己的 e2e 里把上游指向 `127.0.0.1` 假上游，插件在调用时经
`host.config.get` 读取以下 base URL 覆盖键（未设置/空串回落生产默认值，尾部斜杠
会被裁掉）：

| 配置键 | 生产默认值 |
| --- | --- |
| `INTERN_AI_SSO_BASE` | `https://sso.openxlab.org.cn`（登录页地址，begin 的 `authorizationUrl` 与 SSO `Origin`/`Referer` 来源） |
| `INTERN_AI_SSO_API_BASE` | `https://sso.openxlab.org.cn/gw/uaa-be`（SSO 接口前缀：`/api/v1/cipher/getPubKey`、`/api/v1/login/byAccount`、`/api/v1/internal/auth`） |
| `INTERN_AI_DISCOVERY_BASE` | `https://discovery.intern-ai.org.cn`（Discovery 子站换 token 与控制台墨点接口的根） |

推理端点默认值 `defaultBaseUrl` / `manifest.quota.baseUrls` 仍是
`https://discovery-api.intern-ai.org.cn/v1`。

## 覆盖

- `test/manifest.e2e.mjs`：manifest 数据面（`id`/`api`/`version`/`label`/
  `login=token`/`inferWith=api_key`/`defaultBaseUrl`/`allowedHosts`/`quota` 声明/
  `configGroups`）、能力面（`quota` + `login`）、未导出钩子报 hook not found。
- `test/login.e2e.mjs`：token 流 `begin`（默认 `authorizationUrl`、注入 clock 的
  `expiresAtMs`）；`submit` 全链路（RSA PKCS#1 v1.5 加密 `账号||密码+unix 秒` 用
  fixture 私钥解密校验 → `getPubKey` → `login/byAccount` → `internal/auth` →
  Discovery `users/auth`）与会话/凭据落库；人机校验三值转发为请求头；存盘凭据
  兜底与 `discoveryKey` 保留；失败映射（缺凭据、登录被拒、人机校验 B0501、
  401/429、缺 cookie/授权码/token）且不落库；`importToken` / `exchangeCode` /
  `commit`；日志不含 token/密码/cookie。
- `test/quota.e2e.mjs`：`quotaProbe` ok（墨点余额 + tokenPlan 窗口 + 批次视图、
  Bearer + cookie 鉴权请求形状）、批次查询失败降级（余额照报、日志告警且不含
  token）、耗尽 → `no_quota` + `recoverAt`、`access_status≠1` → `blocked`、无会话
  `missing`、401 清会话、403、429（`Retry-After` 头与正文兜底）→ `rate_limited`、
  业务码（-10002/-10001/其它）与 5xx → `unauthorized`/`unknown`、不可达 →
  `unknown` 不 reject。
- `test/config.e2e.mjs`：三个覆盖键真实指向假上游、尾部斜杠裁剪、运行时
  `config.set` 生效、`INTERN_AI_SSO_BASE` 空串/空白/null 回落默认。
- `fixtures/`：`login.json`（含一次性 RSA 公钥/私钥与 token/交换响应）、
  `credits_balance.json`、`credits_balance_exhausted.json`、
  `credits_balance_blocked.json`、`credit_packages.json`（全部为编造样本）。
