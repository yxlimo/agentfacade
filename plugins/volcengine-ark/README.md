# 火山方舟（Volcengine Ark）额度插件

AgentFacade 的第三方平台插件。开放平台推理走宿主通用的 OpenAI 兼容转发（平台行 Base URL + 账号推理 API Key）；本插件只提供控制面套餐额度查询（`quotaProbe`）。

官方事实（火山方舟「Base URL 及鉴权」与 `GetAFPUsage` 文档）：

- 数据面推理 Base URL：`https://ark.cn-beijing.volces.com/api/v3`，鉴权用 `Authorization: Bearer <ARK_API_KEY>`。
- 套餐额度在管控面 `https://ark.<region>.volcengineapi.com/`，接口为 `GetAFPUsage`（Agent Plan）与 `GetCodingPlanUsage`（Coding Plan）。
- 额度接口**仅支持 Access Key 签名鉴权**（HMAC-SHA256 V4，AccessKey ID + SecretAccessKey），不接受 OAuth / SSO 会话，也不接受推理 API Key。

因此本插件不导出 `loginFlow`，也不导出 `credential`：没有 OAuth 登录步骤，账号只需要推理 API Key（推理）与 AccessKey ID / SecretAccessKey（额度）两类凭据。

## 目录

```
index.js              插件本体：manifest + quotaProbe
package.json          仅声明 agentfacade-plugin-test-sdk 开发依赖
README.md             本文件
fixtures/             假上游响应与 manifest 快照
test/harness.mjs      薄封装（只经 agentfacade-plugin-test-sdk 启动真实 pluginrt 运行器）
test/*.e2e.mjs        端到端测试（manifest / quota）
```

## 运行测试

```sh
cd plugins/volcengine-ark
npm test
```

测试经 `agentfacade-plugin-test-sdk` 启动真实的 `pluginrt` moejs 运行时（需要已构建的 `go/bin/agentfacade-plugin-test`，构建命令见 `docs/architecture/plugin-testing.md`），插件源码始终在 Go 宿主进程内执行；Node 侧不 import `index.js`、不手写 host 桩。所有上游请求都打到测试内起的本地假上游（`startFakeUpstream`），不访问外网。

## 契约

### manifest

- `id: volcengine-ark`，`inferWith: "api_key"`，无 `login`。
- `defaultBaseUrl`: `https://ark.cn-beijing.volces.com/api/v3`；套餐路由 `/api/plan/v3`、`/api/coding/v3` 通过平台行 base URL 覆盖。
- `allowedHosts`: `*.volces.com`、`*.volcengineapi.com`。
- `quota.baseUrls`: 三个数据面基址（`/api/v3`、`/api/plan/v3`、`/api/coding/v3`）都认领为额度插件。
- `quota.fields`: `access_key`（AccessKey ID）与 `secret_key`（SecretAccessKey，secret）。
- `configGroups`: `VOLCENGINE_ARK_` 前缀归 `volcengine-ark` 组。

### quotaProbe

入参 `{accountId, id, platform, baseUrl}`；输出 `{state, views, recoverAt, message}`。

- 从 `host.store` 读取 `key:provider:<id>:access_key` / `secret_key`（缺省回退 `VOLCENGINE_ARK_ACCESS_KEY` / `VOLCENGINE_ARK_SECRET_KEY`）；缺任一即 `missing`，不发请求。
- 控制面地址：未覆盖时 `https://ark.<region>.volcengineapi.com`；region 由平台行 Base URL 的 `ark.<region>.volces.com` 推导，缺省 `cn-beijing`。
- 请求：`POST https://ark.<region>.volcengineapi.com/?Action=<Action>&Version=2024-01-01`，body `{}`，头 `X-Date` / `X-Content-Sha256` / `Authorization: HMAC-SHA256 ...`（volc-sdk-golang `GetSignRequest` 等价实现）。
- 套餐探测不绑死平台行 Base URL 路径：`/api/coding/` 先问 `GetCodingPlanUsage`、`/api/plan/` 先问 `GetAFPUsage`，其余（含默认 `/api/v3`）先问 `GetAFPUsage` 再问 `GetCodingPlanUsage`；前一个没有返回窗口时继续问后一个，任一返回窗口即 `ok`。
- 响应解析：
  - Agent Plan：`Result.AFPFiveHour` / `AFPWeekly` / `AFPMonthly`（`Quota`/`Used`/`Total`/`Percent`/`ResetTime`/`ResetTimestamp`），输出 5 小时 / 本周 / 本月三窗。
  - Coding Plan：`Result.QuotaUsage[]` 的 `Level`（`session`/`weekly`/`monthly`）、`Percent`、`ResetTimestamp`（秒），输出三窗。
- 态映射：`ok` / `missing`（缺 AK/SK 或两种套餐都没有窗口）/ `unauthorized`（401/403 或鉴权类错误码）/ `rate_limited`（429 且带 `recoverAt`）/ `unknown`（其他错误）。消息里绝不出现 AK/SK。

## host.config 覆盖键（测试/本地假上游）

| 键 | 作用 | 缺省 |
| --- | --- | --- |
| `VOLCENGINE_ARK_BASE_URL` | 平台行 Base URL 缺省值（用于推导 region 与套餐探测顺序） | manifest `defaultBaseUrl` |
| `VOLCENGINE_ARK_OPENAPI_URL` | 控制面地址 | `https://ark.<region>.volcengineapi.com` |
| `VOLCENGINE_ARK_OPENAPI_HOST` | 仅测试：签名 canonical host 覆盖 | 由控制面地址推导 |
| `VOLCENGINE_ARK_REGION` | 控制面签名区域 | 由 Base URL 推导，再缺省 `cn-beijing` |
| `VOLCENGINE_ARK_ACCESS_KEY` / `VOLCENGINE_ARK_SECRET_KEY` | 控制面 AK/SK 兜底 | 空（优先读 store） |
