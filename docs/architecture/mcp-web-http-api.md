# MCP 与 Web HTTP 接口

给调用网关的插件与客户端用的接口契约：MCP 服务器发现、逐服务器 MCP 代理，以及独立的 Web 搜索与抓取接口。文中 JSON 示例里的网关 key 都是占位符。

## 1. 基址与鉴权

基址为网关地址，默认 `http://<gateway>:6450`。路径以 `/` 开头，直接拼在基址后。

前门 key 开关为 `REQUIRE_API_KEY`（环境变量优先于数据库配置，缺省 `false`）：

- 关闭时是公开模式，任何请求都放行，带不带 key 都一样。
- 开启时，受保护接口要求请求头携带一把已保存的网关 key：
  - `Authorization: Bearer <gateway-key>`，或
  - `x-api-key: <gateway-key>`。
- 读取顺序是 `Authorization` 优先；它非空但不以 `Bearer ` 开头时按原值比较；只有 `Authorization` 为空才回退到 `x-api-key`。选中的值最多剥掉一个开头的 `Bearer `。
- 校验失败返回 `401`：

```json
{"error":{"type":"authentication_error","message":"invalid api key"}}
```

除特别标明「公开」的接口外，下列接口都受这个前门开关约束。错误响应统一使用这个信封：

```json
{"error":{"type":"<error-type>","message":"<可读说明>"}}
```

常见的 `type` 与状态码：

| 状态 | `type` | 场景 |
| --- | --- | --- |
| 400 | `invalid_request_error` | 请求体为空、非法 JSON、字段形状不对 |
| 401 | `authentication_error` | 前门 key 缺失或错误 |
| 405 | `invalid_request_error` | HTTP 方法不支持（响应带 `Allow`） |
| 500 | `api_error` | 网关内部读库失败，不泄漏内部细节 |
| 502 | `api_error` | 下游工具执行失败（Web 接口） |
| 503 | `api_error` | 对应服务未装配 |

## 2. `GET /v1/mcp/servers`：MCP 服务器列表

**公开接口**：不受 `REQUIRE_API_KEY` 影响，无 key、错 key、对 key 返回的内容一致。没有查询参数，没有分页。

请求：

```http
GET /v1/mcp/servers
```

成功响应 `200`，条目按 `id` 升序排列；没有可用服务器时 `data` 是 `[]`：

```json
{
  "object": "list",
  "data": [
    {
      "id": "github",
      "name": "GitHub MCP",
      "endpoint": "/mcp/github",
      "transport": "streamable-http"
    }
  ]
}
```

每个条目只有四个字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | MCP 服务器 id（即路由地址） |
| `name` | string | 服务器显示名（平台行 `label`） |
| `endpoint` | string | 相对网关基址的 MCP 入口，固定为 `/mcp/<id>` |
| `transport` | string | 固定为 `streamable-http` |

服务器进入列表的判定是纯只读的：

- 服务器已启用，且不是内建（builtin）工具服务器。
- 该服务器至少有一个已启用账号携带其鉴权模式所需的凭据：
  - `oauth` 模式：该账号存在非空的 OAuth 会话记录（只检查存在性，不刷新、不校验、不探测上游；token 已过期但会话仍在时条目仍会出现）。
  - `api_key` 模式（或 `auth_mode` 为空）：该账号的 key 槽是 JSON 对象，且 `apiKey` 或 `value` 字段是非空字符串。
  - 其它鉴权模式不出现在列表里。
- 列表不返回上游地址、请求头、账号或凭据，也不做任何上游探测。

错误：

- 非 `GET`：`405`，响应头 `Allow: GET`。
- 读库失败：`500`，`{"error":{"type":"api_error","message":"mcp servers list failed"}}`，不包含底层错误文本。

## 3. `POST /mcp/{server}`：逐服务器 MCP 代理

受前门 key 开关约束。路径里的 `{server}` 必须是服务器列表里可见的 id；请求由网关转发到该服务器的上游，网关负责挑选账号并注入该账号的上游凭据。客户端**不要**在请求里携带上游账号凭据。

### 3.1 传输要求

- 只接受 `POST`；其它方法返回 `405`（`Allow: POST`）的 JSON-RPC 错误。
- `Content-Type` 必须是 `application/json`，否则 `415`。
- `Accept` 必须同时包含 `application/json` 与 `text/event-stream`（例如 `Accept: application/json, text/event-stream`），否则 `406`。
- 如果带 `Origin`，其主机必须与请求的 `Host` 一致，否则 `403`。
- 请求体不是 JSON 对象（空、非 JSON、JSON 数组批量请求）返回 `400`。
- 没有 `id` 的 JSON-RPC 通知返回 `202` 与空响应体，且不会转发到上游。
- 上游响应原样透传（包括状态码与 `Content-Type`）；`text/event-stream` 以流式转发并带 `X-Accel-Buffering: no`、`Cache-Control: no-cache`。

### 3.2 协议版本

支持的协议版本：

- 现代无状态协议：`2026-07-28`（推荐）
- 旧版 initialize 会话协议：`2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`

#### 现代协议（`2026-07-28`）

每个请求都是独立的 JSON-RPC 调用，必须同时满足：

| 位置 | 要求 |
| --- | --- |
| 请求头 `MCP-Protocol-Version` | 必须是 `2026-07-28` |
| 请求头 `Mcp-Method` | 必须与请求体 `method` 相同 |
| 请求头 `Mcp-Name` | `tools/call`、`prompts/get` 时等于 `params.name`；`resources/read` 时等于 `params.uri`；其它方法不需要 |
| `params._meta["io.modelcontextprotocol/protocolVersion"]` | 必须是 `2026-07-28` |
| `params._meta["io.modelcontextprotocol/clientCapabilities"]` | 必须是 JSON 对象（可为 `{}`） |

`Mcp-Name` 值按 MCP 请求头字符串规则编码：普通可打印 ASCII 原样发送；包含非 ASCII、控制字符、首尾空白或本身形如 `=?base64?...?=` 时，按 `=?base64?<标准 base64(UTF-8)>?=` 编码。

示例 `tools/list`：

```http
POST /mcp/github HTTP/1.1
Host: localhost:6450
Authorization: Bearer <gateway-key>
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/list

{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

示例 `tools/call` 的关键请求头：

```http
Mcp-Method: tools/call
Mcp-Name: web_search
```

请求体：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "web_search",
    "arguments": {"query": "example"},
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
}
```

成功响应是上游返回的 JSON-RPC 响应（或 `text/event-stream` 流），状态码透传。

#### 旧版 initialize 会话协议

1. 先发 `initialize`：

```http
POST /mcp/github HTTP/1.1
Host: localhost:6450
Authorization: Bearer <gateway-key>
Content-Type: application/json
Accept: application/json, text/event-stream

{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-plugin","version":"1.0.0"}}}
```

`params.protocolVersion` 必须是上面列出的旧版版本之一。上游成功时，网关在响应头返回自己的 `Mcp-Session-Id`。

2. 后续请求带上这个网关签发的 `Mcp-Session-Id`，以及协商出的 `MCP-Protocol-Version`：

```http
POST /mcp/github HTTP/1.1
Host: localhost:6450
Authorization: Bearer <gateway-key>
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2025-06-18
Mcp-Session-Id: <initialize 响应头里的值>

{"jsonrpc":"2.0","id":2,"method":"tools/list"}
```

缺失或未知的 `Mcp-Session-Id` 返回 `400` JSON-RPC 错误（`message`: `invalid or expired session`，`data.type`: `InvalidSession`）。客户端应使用网关签发的会话值，不要把上游会话值直接发回来。

### 3.3 JSON-RPC 错误

代理自己产生的错误使用 JSON-RPC 2.0 错误信封，`id` 保持请求里的值（无法解析时为 `null`）：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32031,"message":"mcp credential unavailable","data":{"reason":"missing_credential"}}}
```

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `-32700` | 请求体不是合法 JSON / 为空 |
| 400 | `-32600` | JSON-RPC 请求不合法（版本不是 `2.0`、缺 `method`、批量数组、会话无效等） |
| 400 | `-32602` | 参数不合法（缺 `params`、缺协议版本 `_meta` 等） |
| 400 | `-32020` | `Mcp-Method` 或 `Mcp-Name` 与请求体不一致 |
| 400 | `-32022` | 不支持的协议版本（`data.supported` 列出支持值，`data.requested` 为请求值） |
| 403 | `-32600` | `Origin` 主机与 `Host` 不一致 |
| 404 | `-32004` | 未知或已停用的 MCP 服务器（`unknown mcp server`） |
| 405 | `-32600` | 非 POST（带 `Allow: POST`） |
| 406 | `-32600` | `Accept` 未同时包含 `application/json` 与 `text/event-stream` |
| 415 | `-32600` | `Content-Type` 不是 `application/json` |
| 500 | `-32603` | 网关内部错误（`mcp server read failed`） |
| 502 | `-32030` | 上游不可用 / 上游响应过大（`upstream unavailable`、`upstream response too large`） |
| 502 | `-32031` | 没有可用凭据（`data.reason`：`missing_credential`、`unsupported_auth_mode`、`oauth_refresh_failed`） |

`-32004`、`-32030`、`-32031` 是网关自行定义的稳定错误码，客户端可直接按码分支。

## 4. `POST /v1/web/search`：聚合 Web 搜索

受前门 key 开关约束；`REQUIRE_API_KEY=true` 且没有有效 key 时返回 `401`。请求头 `Content-Type: application/json`。请求体必须是一个 JSON 对象，最多读取 1 MiB。

### 4.1 请求字段

```json
{
  "queries": ["first angle", "second angle"],
  "query": "可选：单查询字符串",
  "numResults": 5,
  "includeContent": false,
  "recencyFilter": "month",
  "domainFilter": ["example.com"],
  "category": "general",
  "objective": "可选：搜索意图说明",
  "model": "可选：模型搜索 provider 使用的模型 id"
}
```

| 字段 | 类型 | 缺省 | 说明 |
| --- | --- | --- | --- |
| `queries` | string[] | 无 | 推荐写法；去空白后丢弃空串，非空查询按顺序处理 |
| `query` | string | 无 | `queries` 为空时使用；若值是 `["a","b"]` 这种 JSON 数组字符串，会展开成多个查询 |
| `numResults` | int | `WEB_TOOLS_MAX_RESULTS`（默认 5） | 每条查询的结果上限；小于 1 或未提供时取配置值，最终夹在 1..20 |
| `includeContent` | bool | `false` | 为结果补充正文；provider 直接返回的正文优先，不足时最多再抓取 5 个未覆盖 URL，失败不影响搜索 |
| `recencyFilter` | string | 无 | 时间过滤；只识别 `day` / `week` / `month` / `year`（忽略大小写），其它值忽略 |
| `domainFilter` | string[] | 无 | 域名过滤，去重后应用到聚合结果 |
| `category` | string | 无 | 透传给支持的 provider |
| `objective` | string | 无 | 搜索意图说明，透传给支持的 provider |
| `model` | string | 无 | 模型内搜索 provider 使用的模型，可由配置覆盖 |

`queries` 与 `domainFilter` 也接受数组的 JSON 字符串形式（例如 `"queries":"[\"a\",\"b\"]"`）；字符串不是合法字符串数组时解析失败，该请求返回 `400`（`invalid request body`）。

### 4.2 成功响应

成功时直接返回结构化内容本身（不是工具结果包装），`HTTP 200`，模型 `model` 不返回：

```json
{
  "responseId": "3f0c1d2e9a8b7c6d5e4f3a2b1c0d9e8f",
  "fetchId": null,
  "queries": [
    {
      "query": "first angle",
      "answer": "聚合后的答案文本",
      "error": null,
      "providers": ["searxng", "tavily"],
      "results": [
        {
          "title": "Example Result",
          "url": "https://example.com/a",
          "snippet": "结果摘要"
        }
      ]
    }
  ]
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `responseId` | string | 本次搜索的 id |
| `fetchId` | null | 当前恒为 `null` |
| `queries` | array | 输入非空查询去重/去空白后的逐条结果，顺序与输入一致 |
| `queries[].query` | string | 该条查询词 |
| `queries[].answer` | string | 聚合答案文本；可能包含 `includeContent` 的正文，失败时可能为空串 |
| `queries[].error` | string \| null | 该条查询失败时的错误说明；成功为 `null` |
| `queries[].providers` | string[] | 参与了该条查询的 provider id；为空时该字段可省略 |
| `queries[].results` | array | 归一化结果；无结果时是 `[]` |
| `queries[].results[].title` | string | 标题 |
| `queries[].results[].url` | string | 结果 URL |
| `queries[].results[].snippet` | string | 摘要 |

一条查询的某个 provider 失败不会拖垮其他 provider；部分查询失败时仍返回 `200`，失败查询在 `queries[].error` 里标明。只有所有查询都失败、或根本没有可用搜索配置时，才是整个调用的错误。

### 4.3 错误

请求体为空、不是 JSON、不是 JSON 对象、或顶层是数组/字符串时返回 `400`，不调用 provider：

```json
{"error":{"type":"invalid_request_error","message":"request body is required"}}
```

以下情况属于工具执行失败，返回 `502`，`message` 是脱敏后的可读错误文本：

```json
{"error":{"type":"api_error","message":"No configured search provider available. Enable a search provider in the panel (Web 工具) or register one; built-in providers: ..."}}
```

- 没有非空查询（例如 `{"query":""}`、`{}`、`null`）：`No query provided...` / `No usable query...`
- 没有配置/启用的搜索 provider，或启用的 provider 都没参与聚合
- 所有查询的所有可用 provider 都失败

搜索可并发处理多条查询（最多 3 条同时进行）；每条查询内部的 provider 也会并发执行。搜索的参与集合由配置决定，**不是**调用参数。

## 5. `POST /v1/web/fetch`：Web 抓取

受前门 key 开关约束；与搜索共用同一套前门鉴权和 JSON 错误信封。请求体必须是 JSON 对象，最多读取 1 MiB。

### 5.1 请求字段

```json
{
  "urls": ["https://example.com/a", "https://example.com/b"],
  "url": "可选：单 URL 字符串",
  "mode": "readable",
  "forceClone": false
}
```

| 字段 | 类型 | 缺省 | 说明 |
| --- | --- | --- | --- |
| `urls` | string[] | 无 | 推荐写法；去空白、去重，并行抓取（最多 4 个并发） |
| `url` | string | 无 | `urls` 为空时使用 |
| `mode` | string | `readable` | 仅支持 `readable`（提取正文为 Markdown/文本）与 `raw`（返回原始文本）；`answer`、`extract` 明确报不支持 |
| `forceClone` | bool | `false` | 当前只做参数校验：`mode:"raw"` 时不能同时为 `true`；`readable` 下不改变抓取行为 |

`urls` 也接受数组的 JSON 字符串形式（如 `"urls":"[\"https://example.com\"]"`）；字符串不是合法字符串数组时返回 `400`。

### 5.2 成功响应

成功时直接返回结构化内容，`HTTP 200`：

```json
{
  "responseId": "9a8b7c6d5e4f3a2b1c0d9e8f3f0c1d2e",
  "urls": [
    {
      "url": "https://example.com/a",
      "title": "Example Page",
      "content": "# Example Page\n\n正文 Markdown",
      "error": null,
      "mimeType": "text/html",
      "status": 200,
      "duration": 42
    }
  ]
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `responseId` | string | 本次抓取 id |
| `urls` | array | 每个输入 URL 一项，顺序与去重后的输入一致 |
| `urls[].url` | string | 请求的 URL |
| `urls[].title` | string | 页面/文本标题，可能为空串 |
| `urls[].content` | string | 抓取到的正文；失败时为空串 |
| `urls[].error` | string \| null | 该 URL 失败时的错误说明；成功为 `null` |
| `urls[].mimeType` | string | 内容 MIME 类型；为空时省略 |
| `urls[].status` | int | 上游 HTTP 状态码；为 0 时省略 |
| `urls[].duration` | int | 抓取耗时（毫秒）；为 0 时省略 |

单个 URL 失败（SSRF 拦截、上游 4xx/5xx、内容类型不支持、超过大小上限等）只填该 URL 的 `error`，其它 URL 仍可成功，整体返回 `200`。所有 URL 都失败时返回 `502`。

### 5.3 错误

请求体形状错误返回 `400`（同搜索）：`request body is required` / `invalid request body`。

语义或工具失败返回 `502` 标准错误信封，例如：

- `mode` 不是 `readable`/`raw`，或 `raw` 与 `forceClone` 同时使用
- 没有提供 URL
- 目标地址被 SSRF 校验拦截（web_fetch 默认禁止私网/回环地址）
- 没有配置抓取 provider，或配置了当前版本未实现的 provider
- 所有 URL 都抓取失败

### 5.4 抓取默认行为

- 未配置 `WEB_TOOLS_FETCH_PROVIDERS` 时，默认使用内建 `http` 抓取器。
- 内建 `http` 抓取器在 `readable` 下对 HTML 提取正文为 Markdown，对文本类内容返回原文；在 `raw` 下返回原始文本，但拒绝不可解析的二进制内容类型。
- 每次响应体默认上限 5 MiB（计响应头与读取大小），超过即视为该 URL 失败；重定向手动逐跳校验，默认最多 5 跳。
- 配置了未实现的 fetch provider（如当前的 `crawl4ai`、`brightdata` 等）会产生明确的未实现错误，不会被静默忽略。

## 6. 相关配置键

配置解析顺序统一是：环境变量 > 数据库配置 > 缺省值；空值按未配置处理。

| 键 | 缺省 | 作用 |
| --- | --- | --- |
| `REQUIRE_API_KEY` | `false` | 前门 key 开关；关闭时所有接口公开 |
| `WEB_TOOLS_FETCH_PROVIDERS` | 空（等价 `http`） | 逗号分隔的抓取 provider 列表 |
| `WEB_TOOLS_MAX_RESULTS` | `5` | 搜索请求未指定 `numResults` 时的默认结果数 |
| `WEB_TOOLS_SEARCH_TIMEOUT_MS` | `30000` | 普通搜索调用超时 |
| `WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS` | `120000` | 模型内搜索 provider 的调用超时 |
| `WEB_TOOLS_FETCH_TIMEOUT_MS` | `30000` | 单 URL 抓取超时 |
| `WEB_TOOLS_FETCH_MAX_BYTES` | `5242880` | 单 URL 抓取响应体上限（字节） |
| `WEB_TOOLS_<ID>_API_KEY` | 空 | 单个内建搜索/抓取 provider 的 API key |
| `WEB_TOOLS_<ID>_BASE_URL` | provider 默认值 | 单个 provider 的 base URL 覆盖（`searxng` / `ollama` 另有旧键 `WEB_TOOLS_SEARXNG_URL` / `WEB_TOOLS_OLLAMA_URL`） |
| `WEB_TOOLS_<ID>_MODEL` | provider 默认值 | 模型内搜索 provider 的模型覆盖 |
| `MCP_WEB_FETCH_ENABLED` | — | 遗留兼容键，已不控制任何 Web 能力；Web 搜索/抓取独立于 MCP |

搜索 provider 的启用、聚合参与和顺序不是配置键：`web_tool_provider` 表只保存**已添加**的搜索源行（`enabled` / `aggregate` / `sort_order`），通过 `ListWebToolProviders` / `AddWebToolProvider` / `RemoveWebToolProvider` / `SetWebToolProviderState` / `SetWebToolProviderOrder` 管理。内置注册表与活动插件的 provider 组成模板目录（`ListWebToolProviderTemplates`），不在表里即未添加；新建库只把 6 个无需凭据的内置源（`exa`、`parallel-mcp`、`keenable`、`anysearch`、`degoog`、`duckduckgo`）作为默认已添加行。

插件搜索 provider 通过插件 manifest 的 `webProviders: [{id, label, allowedHosts?}]` 与导出 `webSearch.search(host, ctx)` 注册，参与同一套搜索配置与聚合流程；插件出站请求用 `host.http.fetch`，密钥由宿主按 manifest 的 `auth` 规则注入，插件不能直接读取 secret。

## 7. 最小调用顺序

用网关接入一个 MCP 服务器：

1. `GET /v1/mcp/servers`（公开）取 `id` 与 `endpoint`。
2. 对 `endpoint` 发起 `POST`，按 3.2 选择现代或旧版协议，带上网关 key（若网关开启前门）。
3. 拿到 `tool` 后按 `Mcp-Method` / `Mcp-Name` 头调用 `tools/call`。

用网关的 Web 能力：

1. `POST /v1/web/search` 搜索，读 `queries[].results` 与 `queries[].answer`。
2. 需要网页正文时，对结果 URL 调 `POST /v1/web/fetch`，读 `urls[].content`。
