# 插件开发与宿主契约

面向在 `plugins/<id>/` 下编写或维护插件的作者。测试运行器、SDK 与 CI 分工见
[plugin-testing.md](./plugin-testing.md)。
调用网关 MCP / Web HTTP 接口的完整契约见
[mcp-web-http-api.md](./mcp-web-http-api.md)。

## 1. 仓库边界与加载

- 每个插件目录是独立仓库根：`index.js`（正在生效的入口）、`manifest.json`
  （可选，加载时与 `index.js` 的 `manifest` 导出对照）、`package.json`、
  `test/`、`test/fixtures/`、`README.md`。
- 插件代码只在生产同一个 Go `pluginrt` / moejs 运行时里执行；Node 只做测试编排，
  不 import 插件代码，也不手写 `host` 桩。
- 插件不得跨目录 `import` 另一个插件，也不得在宿主仓库写针对某个真实插件的测试
  （宿主侧只保留合成插件契约测试）。
- 插件平台/区域由 manifest 驱动：插件加载来源支持 `dir:<name>`（本地目录扫描）与
  `github:<owner/repo>`（启动时克隆到数据目录并复用）；平台行、能力、配置分组都
  不靠宿主里的硬编码 kind 表。

## 2. manifest 与导出的钩子

`export const manifest` 至少包含：

| 字段 | 说明 |
| 字段 | 说明 |
| --- | --- |
| `id` | 插件唯一 id |
| `api` | 插件 API 版本（当前 `^1`） |
| `version` | 插件自己的版本号；缺失会加载失败 |
| `label` | 插件显示名 |
| `platforms` | 平台注册数组：每个条目 `{kind,login?,inferWith?,policies?,defaultBaseUrl?,allowedHosts?,modelRefreshIntervalMs?,manualModelRefreshDisabled?}`，一个条目注册一种可选平台 kind；`kind` 全局唯一、不得为保留的 `api`，条目没有 `label` 与 `region` 字段；平台显示名取插件顶层 `label` |
| `mcps` | MCP transform 注册数组：`{id,label,allowedHosts?}`，`id` 全局唯一 |
| `webProviders` | 搜索 provider 注册数组：`{id,label,allowedHosts?}`，`id` 全局唯一；同时导出 `webSearch.search(ctx, input)` |
| `configGroups` | 设置面板里的配置项分组（仅用于分组展示，不作为 `host.config.get` 的读取白名单） |
| `configFields` | 插件自有配置项声明（`{key,label,type,secret,fallback?,description?,unit?}`，`unit: "milliseconds"` 时面板按毫秒显示）；声明什么就展示什么，`host.config.get` 也只放行其中非 secret 键，其余未声明键返回 `null`；secret 字段仅由宿主按 `auth` 注入出站请求 |
| `quota` | 开放平台额度插件登记：`{id, baseUrls, label, fields?}`；依赖本地推导额度的平台不需要 |

钩子按导出名发现：`handle`（REQUEST）、`quotaProbe`
（QUOTA）、`credential`（CREDENTIAL）、`loginFlow`（LOGIN）、`catalogRefresh`（模型目录刷新）、
`benefits`（BENEFITS）、`jobs`、`webSearch`（WEB_SEARCH）等。导出后由加载器校验形状，不合法直接加载失败。

## 3. 运行时与宿主原语

插件运行在受信任的 moejs 运行时里，全局有标准 Web 原语 `fetch` /
`Request` / `Response` / `Headers` / `ReadableStream` / `AbortSignal` / `URL` /
`URLSearchParams` 以及宿主对象 `host`；**没有** Node 的 `process` / `require` /
Buffer / 定时器线程。IO 与等待必须走：

```text
fetch(input, init) -> Promise<Response>   // 标准 Web fetch，受 manifest allowedHosts 约束
host.oauth.pkce() / discoverProtectedResource(opts) / discoverAuthorizationServer(opts)
  / registerClient(opts) / authorizationUrl(opts) / exchangeCode(opts) / refresh(opts)
  / deviceAuthorize(opts) / deviceAccessToken(opts) -> Promise<...>
host.store.account.get(key) / set(key, value | updater) / list(prefix) / delete(key)
host.store.plugin.get(key) / set(key, value | updater) / list(prefix) / delete(key)
host.store.secrets.get(key) / set(key, value, kind) / delete(key) -> Promise<json|null|value|keys|bool>
host.config.get(key) -> json|null
// 平台与账号不在 host 上：见下面的 ctx（每个钩子调用的第一个参数）
host.log.debug/info/warn/error(msg, ...fields)
host.now() -> epoch ms
host.sleep(ms) -> Promise<void>   // 唯一等待原语，受当前调用 deadline 约束
host.uuid() -> string
host.crypto.encryptSecret(pem, plaintext)
host.crypto.aes128CbcEncrypt(key, iv, plaintext)
host.crypto.sha256(text) -> base64url
host.crypto.hmacSha256(key, data) -> base64url  // key/data 可传字符串或 Uint8Array
host.crypto.randomBytes(n) -> base64url（n 字节）
```

- 每次钩子调用都有调用时限（默认 30 秒）；`host.sleep(ms)` 超过剩余时限、负数、
  NaN/Infinity 或参数个数不对都会拒绝。不要伪造 `setTimeout`，轮询逻辑一次调用只等
  一轮并把等待交给宿主继续轮询。
- `host.store` 分三个命名空间：`account` 按当前 hook 绑定的账号作用域（宿主绑定，JS 只传 `key`，不能访问别的账号），
  存账号级状态（如盐、领取快照、目录缓存）；`plugin` 按插件作用域存插件级状态（学习集合等）；`secrets` 按 `key`
  全局存凭据行（`session:provider:*`、`key:provider:*`、cookie 凭据等），`set` 可带 kind（`session` / `key` / `account` / `secret`，省略为 `secret`），传 `null` 即删除。
  `account`/`plugin` 的 `set` 可传同步 updater 函数做读-改-写：宿主在同一事务内读现值、调用 updater、写回，updater 抛错、返回 Promise/thenable 或内部再调用 `host.store.*`（事务内重入）都会被拒绝且不落盘。旧的扁平 `host.store.get/set` 已删除。
- `host.config.get(key)`：只放行 manifest `configFields` 中声明的非 secret 键；secret 字段与未声明键（包括 `configGroups` 前缀命中的键）一律返回 `null`。`manifest.auth` 的密钥值只在宿主侧注入出站请求，插件拿不到原文；响应体、响应头与错误文本中的密钥回显会被脱敏。
- 生产环境的 `fetch` 只允许 https 且受 manifest `allowedHosts` 约束，支持
  `redirect: "manual"`；测试运行器打开 `AllowInternal` 以访问本地 `127.0.0.1` 假上游。
- `host.oauth` 是 OAuth 协议的宿主原语，内部用 `modelcontextprotocol/go-sdk`
  的 `oauthex`/`auth` 与 `golang.org/x/oauth2`，与 `fetch` 共用同一套
  manifest `allowedHosts`、私网/loopback 拒绝、重定向与响应体上限。带请求体的
  令牌/注册请求不会跟随跨源重定向。`discoverAuthorizationServer` 除标准字段外
  元数据文档同源时），供无法直连回调的部署轮询完成登录。
- `host.oauth.deviceAccessToken(opts)` 只发一次轮询请求并原样返回 `authorization_pending` /
  `slow_down` / `access_denied` / `expired_token` 等错误码，不内部循环或 sleep；轮询节奏由
  插件的 `poll` 与宿主调度掌握。
- 令牌/授权请求可传 `extraParams`（表单或查询扩展参数）与 `headers`（如厂商要求的
  `User-Agent`）；归一化后的 token 带 `extra` 字段承载 `org_id` 等非标准响应字段，
  标准字段仍是 `accessToken` / `refreshToken` / `expiresIn` / `expiresAtMs` 等。
## 4. 登录钩子 `loginFlow`

按 `manifest.login` 使用对应钩子：

| 登录方式 | 钩子 |
| --- | --- |
| `device` / `browser` | `begin(ctx, input)`、`poll(ctx, input)`（`input.ticket`）、`commit(ctx, input)`（`input.session`） |
| `password` | `submit(ctx, input)`（input 为凭据对象）、`commit(ctx, input)`（可选 `begin` 返回待办会话） |
| `token` / `code` | `begin(ctx, input)`、`exchangeCode(ctx, input)`（`input.code`）或 `importToken(ctx, input)`（`input.token`）、`commit` |

所有钩子都以 `hook(ctx, input)` 调用（`handle` 除外，见 4.3）。`ctx` 统一为：

```json
{
  "pluginId": "插件 id",
  "platform": {"platformId": "平台行 id", "kind": "平台 kind", "label": "平台显示名", "baseUrl": "base_url", "allowedHosts": []},
  "account": {"id": "账号行 id"},
  "signal": "AbortSignal（随调用取消）"
}
```

未绑定平台时 `platform` 为 `null`，未绑定账号时 `account` 为 `null`。登录的 `loginId` 与 `ticket` 不在 `ctx` 上：`poll` 的 `input.ticket` 是 `begin` 返回的 `state`，`exchangeCode` 的 `input` 带 `{code, loginId, ticket}`。

- `loginId` 在 `begin/poll/commit/exchangeCode` 全程一致（`exchangeCode` 在 `input.loginId`）；`ticket` 是 `begin` 返回的
  `state` 对象（由宿主保存并在后续钩子以 `input.ticket` 原样回传）。并发登录请按 `loginId` 隔离
  `host.store` 里的 pending 状态（如 PKCE `code_verifier`/state），不要再用账号级
  单键；`exchangeCode` 是用户粘贴授权码触发的，请求里带 `login_id`，宿主据此取回
  对应会话并把 `loginId`/`ticket` 放进 `input` 传入。
- `begin` 需要返回 `{method, authorizationUrl, userCode, expiresAtMs, message, state}`；
  `poll` 返回 `{state: "pending"|"approved"|"failed"|"expired", message, session}`，
  `approved` 时 `session` 传给 `commit`，`commit` 返回凭据 id 字符串。
- `exchangeCode` 返回 `{ok, message, credentialId, accountId}`；`importToken` 同形。
- 登录失败/拒绝用抛出 Error 的方式表达，消息会直接展示给用户；不要在消息或日志里
  输出 cookie、token、密码片段。
## 4.1 搜索 provider 钩子 `webSearch`

在 `manifest.webProviders` 中声明条目并导出 `webSearch: { search(ctx, input) }` 的插件
注册为搜索 provider（能力 `PLUGIN_CAPABILITY_WEB_SEARCH`）。`input` 为
`{query, numResults, includeContent, recencyFilter, domainFilter, category, objective, model}`；
返回值规范化为 `{answer?, results: [{title, url, snippet, content?}]}`。插件不直接读取自身
secret 字段，出站请求的密钥由宿主按 `manifest.auth` 注入；`allowedHosts` 同时约束可请求主机
与可注入主机。

一个插件可以同时在 `platforms[]`、`mcps[]`、`webProviders[]` 各注册多项；平台行通过
`plugin_id` 归属到插件，同一插件的不同平台行是独立行、独立启停、独立运行时池。平台相关
钩子用 `ctx.platform` 读取当前绑定行：`{platformId, kind, label, baseUrl, allowedHosts}`
（未绑定平台时为 `null`）；`kind` 来自当前行所选 manifest `platforms[]` 条目，宿主不注入
region 或账号类型语义。

## 4.2 模型目录刷新 `catalogRefresh`

模型目录状态归宿主，插件必须无状态：不要用模块级变量缓存目录，也不要把目录写进
`host.store`。宿主按平台行维护进程内目录缓存，面板与 `/v1/models` 只读宿主缓存；
插件只负责在每次刷新时直接返回完整目录数组。

- 钩子签名：`catalogRefresh(ctx, input)`，`input.force` 为 true 表示手动或登录后的
  强制刷新。每次调用按当前 `ctx.platform` / 账号上下文请求上游，返回完整
  CatalogModel 数组（`id`、`displayName`、`contextWindow`、`maxOutputTokens`、
  `reasoning`、`toolCall`、`effortOptions`、`credits` / `billing`、`modalitiesInput` /
  `modalitiesOutput`）。无会话或上游失败时可按插件语义返回兜底目录或抛错。
- 宿主调用时把结果写入宿主内存缓存并重播已发布模型；插件平台不写
  `platform.models`，宿主也不在读取路径调用插件 `models()`。
- 自动刷新间隔由 manifest 平台条目的 `modelRefreshIntervalMs` 覆盖（缺省 30 分钟）；
  手动刷新按钮是否出现由 `manualModelRefreshDisabled` 控制，声明为 true 时宿主拒绝
  手动 `RefreshPlatformModels`，自动刷新仍可进行。
- 宿主不再向请求入口注入目录字段（`catalogModel` / `catalogMaxOutput`）；`handle(ctx, call)` 只给
  `modelId` 与方言标准 `body`，模型档位由插件自己掌握。

## 4.3 请求入口 `handle(ctx, call)`

- 签名：`handle(ctx, call)`，`ctx` 在前；`ctx` 带 `{platform, account}`，`call` 带
  `{modelId, dialect, body, signal}`。`body` 是宿主已按目标方言转换好的标准请求对象，
  `call.modelId` 与 `body.model` 一致（平台注册的 model id）。
- 返回值必须是标准 `Response`（`Response.json(...)` / `new Response(stream, {status, headers})` /
  直接返回上游 `Response`）。宿主读 `status`、`headers`、`body`，并按 `call.dialect` 解码成
  IR 再编码成客户端方言；不是原样透传。`body` 若是原始字节流，其内容仍须是该方言的标准
  JSON / SSE。失败通过 `Response` 状态码或 `throw` 表达，错误归类与重试由宿主处理。
- 插件在请求路径自己用全局 `fetch` 访问上游、自己读 `host.config` / `host.store`；
  不再有 `forward` / `forwardStream` / `onStreamEnd` 钩子与 `host.http.fetch` 包装。



## 5. `quotaProbe` 与额度视图

宿主调用 `quotaProbe(ctx, input)` 时 `ctx` 形状：

```json
{
  "platform": {"platformId": "平台行 id", "baseUrl": "平台行配置的 base_url（已 TrimSpace，可能为空串）"},
  "account": {"id": "账号行 id"}
}
```

- `ctx.platform.baseUrl` 在定时刷新与凭据页测试两处都传入；若平台行没配，回退到
  `host.config` 的覆盖键或 manifest `defaultBaseUrl`。
- 返回值（JSON 可序列化）：

```json
{
  "state": "ok | missing | unauthorized | rate_limited | no_quota | unknown",
  "message": "给用户看的说明，禁止包含凭据片段",
  "recoverAt": 1700000000000,
  "views": [
    {
      "upstreamId": "平台 id",
      "accountId": "账号 id",
      "balance": {
        "available": 0, "total": 0, "used": 0, "unit": "点",
        "lots": [{"id": "", "sourceLabel": "", "remaining": 0, "expiresAt": 0, "status": ""}],
        "nextExpiryAt": 0, "note": ""
      },
      "tokenPlan": {
        "windows": [{"label": "", "kind": "", "remainingPercent": 0, "resetsAt": 0}]
      }
    }
  ]
}
```

- 宿主只取 `views` 里第一个非空视图的 `balance` 或 `tokenPlan` 填面板；`state` 必须
  是已知枚举，否则按「没有答上来」处理。`recoverAt` 是毫秒时间戳（没有就省略/null）。
- 探测错误用返回 `state` + `message` 表达，不要 reject；真 reject 会被宿主落成
  `unknown`。`message` 里绝不能出现 AK/SK、cookie 或 token 片段。

## 6. 本地假上游与插件自测

- 运行器：`agentfacade-plugin-test`（`go/cmd/agentfacade-plugin-test`），用生产同一个
  `pluginrt.Host` 加载插件，测试模式只额外打开临时数据目录与 `AllowInternal`。
- 测试包：`agentfacade-plugin-test-sdk`（宿主仓库内位于 `tools/plugin-test-sdk`）的 `startPluginTest` / `call` /
  `callHandle` / `startFakeUpstream` / `storeAccountGet` / `configSet` / `clockAdvance` 等；`call(hook, input, opts)` 的
  第二个参数是钩子的 `input`，第三个参数是测试绑定（`{accountId, platform}`）。调用
  `callHandle(ctx, call, opts)` 时走 handle 契约，返回 `{status, headers, body}`；
  模拟并发登录时把 `ticket` 放进 `input`（如 `{ticket}`），`loginId` 在 `exchangeCode` 的 `input` 里。
- 假上游只监听 `127.0.0.1`，插件用全局 `fetch` 真实打到本地上游；插件的上游地址
  应可通过 `host.config` 覆盖，避免 e2e 依赖外网。
- 每个插件目录自带 `package.json`（`npm test` 跑 `node --test test/*.e2e.mjs`），
  测试夹具里的上游响应必须是编造的样例，不得包含真实账号数据。

## 7. 已知缺口与需在线核实项

- 宿主只提供第 3 节列出的原语；插件不要依赖 moejs/Node 的其他全局对象或模块。
- `quotaProbe` 视图目前只解析第一个非空 `balance` / `tokenPlan`，更复杂的多视图
  合并需要宿主继续扩展。
- 火山方舟插件（`plugins/volcengine-ark`）只提供控制面 AK/SK 签名额度查询
  （`GetAFPUsage` / `GetCodingPlanUsage`），不导出 `loginFlow` / `credential`；
  数据面推理走开放平台通用 OpenAI 兼容转发（平台行 Base URL + 推理 API Key）。
  控制面真实响应字段与签名仍待真实账号在线复核。
- 登录会话的持久化与并发隔离已由 `loginId` + `ticket` 契约覆盖；旧插件若仍使用
  账号级单键 pending，只会在并发登录时互相覆盖，需要自行升级。
