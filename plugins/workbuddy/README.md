# AgentFacade 插件：WorkBuddy（双平台）

这是一个独立插件仓库根（`plugins/workbuddy`），入口是 `index.js`。一个插件声明两个
平台：`kind=workbuddy`（中国区，slot `cn`）与 `kind=workbuddy-ai`（国际区，slot
`global`）。运行时用 `host.platform().kind` 区分平台并选端点表/版本口径；会话行
`region` 字段仅作内部 slot 标签（`cn` / `global`），不读请求里的 region 决定平台。
同一插件多平台行时状态只按当次调用的平台面解析，不用模块级可变变量串状态。
CatalogModel 数组（失败按本区兜底表），插件不缓存目录、不写目录 store；请求入口
`handle(ctx, call)`（ctx 在前、call 在后）经全局 `fetch` 发上游并把标准 `Response`
原样交回宿主，manifest 两个平台条目均声明上游方言 `dialect: "openai"`；新契约
`call` 不带目录注入面，`max_tokens` 查不到落默认 64000、模型分支重写跳过。

## 测试

测试用宿主的 `agentfacade-plugin-test` 运行器在**真实 `pluginrt` / moejs 运行时**里
加载本插件，Node 只负责编排和断言：

- `test/harness.mjs` 从 `agentfacade-plugin-test-sdk` 包引入
  `startPluginTest` / `startFakeUpstream`（package.json 的 devDependency）；
- 测试不 `import` 插件源码到 Node，也不手写 host 桩；插件所有 hook 都由运行器在 Go
  宿主进程里执行；
- 所有上游请求打到 `127.0.0.1` 的本地假上游（测试模式打开 `AllowInternal`），
  不访问外网；
- 同一套用例按两个平台 kind 参数化各跑一遍（`PLATFORMS` 表），假上游只接当前平台的
  base 键、另一平台指向死地址，串区请求必然失败。

运行：

```bash
npm test                     # 等价于 node --test test/*.e2e.mjs
# 或从宿主仓库根：
node --test plugins/workbuddy/test/*.e2e.mjs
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
| `WORKBUDDY_CN_BASE` | `https://copilot.tencent.com` | 中国区登录 / 刷新 / 配置 / 聊天 / 账本端点根 |
| `WORKBUDDY_CN_ORIGIN` | `https://www.codebuddy.cn` | 中国区 origin |
| `WORKBUDDY_GLOBAL_BASE` | `https://www.workbuddy.ai` | 国际区端点根 |
| `WORKBUDDY_GLOBAL_ORIGIN` | `https://www.codebuddy.ai` | 国际区 origin |
| `WORKBUDDY_CHAT_BASE` | 空（企业云托管域走 `https://<domain>`，否则区域站点端点） | 聊天、账本、目录抓取、刷新、账号列表的统一基址（最高优先） |
| `WORKBUDDY_VERSION` | 空（按区默认：cn app `5.13.2` / CLI `2.185.0`；global app `5.12.5` / CLI `2.181.0`） | 桌面端版本号覆写（UA 与 `X-IDE-Version`），非法形回落当区默认 |
| `WORKBUDDY_AUTH_PLATFORM` | `workbuddy` | 登录 start 的 `platform` 参数 |
| `WORKBUDDY_LOGIN_POLL_MS` | `3000` | 每轮登录 poll 前的等待（真实 `host.sleep`） |
| `WORKBUDDY_LOGIN_TIMEOUT_MS` | `600000` | 登录票据有效期（10 分钟） |
| `WORKBUDDY_REFRESH_BUFFER_MS` | `86400000` | 距过期多久内触发刷新（24 小时） |

`cfgNumber` 对空串/非法值回落代码默认值（不是 `Number("") === 0`）。测试文件包括：

企业账号（教育公益版等）：登录成功后按登录页所选账号经 `/v2/plugin/login/account` 与
`/v2/plugin/accounts` 挑定企业，落库 `enterpriseId` / `enterpriseName`；聊天、账本、签到、
目录抓取与刷新请求带同值 `X-Enterprise-Id` / `X-Tenant-Id`。会话 domain 命中企业云托管域
（`*.sso.copilot.tencent.com` / `*.copilot.qq.com` / `*.sso.codebuddy.cn`，IOA 两域除外）时
请求基址走 `https://<domain>`。企业额度在个人账本无 packages 时读企业用量接口。
主 UA 为 CLI 全形 `WorkBuddy/<app> <appName>/<app> CLI/<cli>`，登录类请求保持
`WorkBuddy/<app>` 形；`custom:` / `custom-local:` 模型请求不带 `X-Private-Data` 与
`X-Agent-Intent`。

- `test/manifest.e2e.mjs`：manifest、双平台条目（`modelRefreshIntervalMs` / `manualModelRefreshDisabled`）、
  allowlist（含企业通配域）、能力面、无状态 `catalogRefresh` 兜底目录（cn 16 个同步上游 CN_MODELS
  发布时滤除坏模型；global 独立兜底表）、独立仓库根不跨插件 import 的静态守卫；
- `test/login.e2e.mjs`：浏览器登录 `begin → poll pending（host.sleep）→ approved → commit`、
  `expired` / `failed` / 错误脱敏、默认超时回落、平台由 kind 面固定（历史 region 字段不压过 kind）；
- `test/quota.e2e.mjs`：`health` / `quotaProbe` / `credential`（ok、missing、unauthorized、
  no_quota、unknown）、日志不含 token、会话 slot 与当次 kind 不一致时以 kind 面为准；
- `test/refresh.e2e.mjs`：`refreshSession`（新鲜跳过、轮换落库、401/500 拒绝、缺 token、
  无会话）、日志不含 token；
- `test/catalog.e2e.mjs`：`catalogRefresh` 无状态远程目录解析/裁剪/重复调用真实再打上游、
  cn/global 发布表差异、远程失败回落兜底表、`startup.ensure` 只看会话与 `startup.describe`；
- `test/benefits.e2e.mjs`：`benefits` 签到与成长中心、`startup.ensure` 浏览器登录落库、
  `startup.afterLogin` 只跑签到不拉目录；
- `test/forward.e2e.mjs`：`handle(ctx, call)` 成功请求形状（双平台出站头与请求体）、
  身份重写、effort 钳制、上游 `Response` 直通（状态/头/SSE 字节）、429 重试、
  401 凭据拒绝脱敏、500/400 直通、企业头随登录落库、reasoning-only 历史归一。
