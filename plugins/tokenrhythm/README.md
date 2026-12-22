# tokenrhythm 插件（练手单）

开放平台额度插件的 JS 形态平移。数据源（只读对照）：旧 TS 版/lib/tokenrhythm/。

本目录同时是 `tokenrhythm` 插件的独立仓库根：`index.js`、`package.json`、`test/`、
`test/fixtures/`、`README.md` 都在目录内。宿主仓库只提供通用插件运行时与
`agentfacade-plugin-test` 运行器，不在宿主里写本插件的行为用例。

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
AGENTFACADE_PLUGIN_TEST_BIN=/tmp/agentfacade-plugin-test npm --prefix plugins/tokenrhythm test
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
| `TOKENRHYTHM_API_BASE` | `https://tokenrhythm.studio` |

推理端点默认值 `defaultBaseUrl` / `manifest.quota.baseUrls` 仍是
`https://tokenrhythm.studio/v1`。

## 测试覆盖

- `test/manifest.e2e.mjs`：manifest 面（`login=password`、`inferWith=api_key`、
  allowedHosts、钱包 `quota` 声明、`configGroups`）与能力面。
- `test/login.e2e.mjs`：账号密码登录 `begin → submit → commit`；`POST
  /api/auth/login` cookie 交换与会话过期 TTL；`remember=false` 的密码保留规则与
  `apiKey` 保留；会话只在 commit 落库；HTTP 错误与缺 cookie 的失败映射。
- `test/quota.e2e.mjs`：`quotaProbe` 钱包余额 + 批次视图与钱包请求形状；
  `no_quota` + `recoverAt`；无凭据 `missing`；过期会话自动登录并保存新会话；
  401 清会话（CSRF 错误不清）；429 `Retry-After` → `recoverAt`；业务码 / 缺 data /
  5xx → `unknown`。
- `fixtures/`：`wallet_summary.json`、`wallet_empty.json`、`expiring_credits.json`、
  `login.json`（编造样本）。

## manifest

| 字段 | 值 | TS 出处 |
|---|---|---|
| id | "tokenrhythm" | 旧 TS 版/lib/tokenrhythm/index.ts:11（PlatformPlugin.id） |
| api | "^1" | 方案 §3 |
| label | "TokenRhythm" | 方案 §3 |
| login | "password" | 旧 TS 版/lib/tokenrhythm/accounts.ts:343（tokenRhythmLoginFlow.method） |
| inferWith | "api_key" | 旧 TS 版/lib/kinds/compatible-platform.ts:168（开放平台工厂 inferWith） |
| defaultBaseUrl | "https://tokenrhythm.studio/v1" | 旧 TS 版/lib/tokenrhythm/config.ts:20（INFER_BASE 默认值） |
| allowedHosts | ["tokenrhythm.studio"] | config.ts:14（API_BASE 默认 origin；钱包接口实际请求域） |
| quota.id | "tokenrhythm-wallet" | 旧 TS 版/lib/tokenrhythm/quota-plugin-id.ts:7 |
| quota.baseUrls | ["https://tokenrhythm.studio/v1"] | 旧 TS 版/lib/tokenrhythm/quota-plugin.ts:92 |
| quota.label | "TokenRhythm 钱包" | quota-plugin.ts:91 |
| quota.fields | [] | quota-plugin.ts:93（查额度用会话，不另填凭据段） |
| configGroups | 同 TS config-group.ts | 旧 TS 版/lib/tokenrhythm/config-group.ts:11-15 |

kind 不导出：开放平台四家无自有 kind（方案 §3），缺省走 openai。

## 钩子

- quotaProbe(accountRef) — TS QuotaPlugin.probe 的平移。入参收 {accountId, platform?}，
  也收 {id}（TS ProviderRow）；apiKeyRef 不读（钱包只认会话）。
- loginFlow {begin, submit, commit} — TS tokenRhythmLoginFlow 平移。
  submit 只换会话不写会话；commit 才落 store 并返回 session 行键。

## 三格口径（与 TS 一致，不编造）

- 余额格：availableCny/currency/lots/nextExpiryAt/expiringCny（BalanceView）。
  2099-12-31 标记的批次是「永不过期」，expiringCny 计算时排除。
- 积分格、套餐格：本插件不产出（TS 也没有）。
- 状态七态：ok/no_quota/blocked/unauthorized/rate_limited/missing/unknown。
  本插件从不产出 blocked。

## store 键（沿用 TS 写法）

- 凭据：`key:provider:<accountId>:account`（{account,password,apiKey}）
- 会话：`session:provider:<accountId>`（cookie/csrf/expiresAtMs…）

## 硬规则平移

- probe 不许 reject：registry 注释（旧 TS 版/lib/core/quota-plugin-registry.ts:58）。
- baseUrls 冲突登记即抛：registry:50,104,117 —— 这是宿主登记面行为，
  插件侧 manifest 只声明一份地址，冲突在 pluginrt 登记时判定。
- 链路可达性：quotaProbe → credentialOf → sessionFor → platformGet → wallet/credits
  → walletViews / stateOfFailure，go 宿主落定后走同一条链。
