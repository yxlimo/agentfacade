# mcp-oauth

通用 MCP OAuth 2.1 认证插件（设计 §5.3）。它只做一件事：给 MCP 上游请求提供
凭据。协议栈与路由都在网关里，插件的两个导出点各管一半：

- `loginFlow`（`method: "browser"`）：面板发起登录后，`begin` 给出授权地址，
  `poll` 在浏览器回调之后换令牌，`commit` 把会话写进账号作用域 store；
  `exchangeCode` 支持手动回填授权码。
- `mcpAuthHeaders(host, ctx)`：每个上游请求前返回 `{state, headers}`，
  `state` 取 `ready` / `missing` / `expired`。
- `mcpAuthRefresh(host, ctx, challenge)`：上游返回 401 时刷新一次，
  `challenge` 带 `status` 与 `wwwAuthenticate`。

## 流程要点

1. 受保护资源元数据：先用 `WWW-Authenticate` 里的 `resource_metadata`
   （RFC 9728），再试 `origin/.well-known/oauth-protected-resource<path>`，最后
   退到根 `/.well-known/oauth-protected-resource`。声明的 `resource` 必须等于
   目标 MCP 服务器地址（归一后比较）。
2. 授权服务器元数据：`issuer/.well-known/oauth-authorization-server`，其次
   `issuer/.well-known/openid-configuration`；返回的 `issuer` 与发现地址不一致
   时不采用。
3. 客户端注册优先级：`MCP_OAUTH_CLIENT_ID`（+ 可选
3. 客户端注册优先级：`MCP_OAUTH_CLIENT_ID`（+ 可选
   `MCP_OAUTH_CLIENT_SECRET`）预注册 > 按 `oauth:client:<issuer>` 复用的缓存
   > CIMD（元数据声明 `client_id_metadata_document_supported` 且配置
   `MCP_OAUTH_CLIENT_METADATA_URL`）> 动态客户端注册。注册结果按账号与
   `issuer` 绑定存在 store，授权服务器变化时不会复用旧客户端。
4. PKCE 一律 S256，verifier 与 challenge 由 `host.oauth.pkce()` 生成（宿主用
   x/oauth2 生成器，插件不自己哈希）。授权 URL 由 `host.oauth.authorizationUrl`
   拼装，其中带 RFC 8707 的 `resource`（目标 MCP 服务器的规范 URI）。
   令牌交换与刷新走 `host.oauth.exchangeCode` / `host.oauth.refresh`，同样携带
   RFC 8707 的 `resource`；refresh_token 轮换由插件在刷新结果里保留/替换。
5. 回调按 RFC 9207 校验 `iss`（错误响应同样校验）；`state` 不符直接失败。
   错误描述不进入返回文案。
6. 会话只存 `session:provider:<accountId>`：`accessToken`、`refreshToken`、
   宿主的 `expiresAtMs` 等。过期前 30 秒就当 `expired`。刷新成功才返回新头；刷新
   失败清掉会话并返回 `expired`，绝不再用旧 `access_token`。

## 配置键

| 键 | 作用 |
| --- | --- |
| `MCP_OAUTH_REDIRECT_URI` | 没有面板 origin 时使用的公开回调地址（面板发起登录时由宿主传 `origin`，自动拼 `/mcp/oauth/callback`） |
| `MCP_OAUTH_CLIENT_ID` | 预注册客户端 id（优先于 CIMD 与 DCR） |
| `MCP_OAUTH_CLIENT_SECRET` | 预注册客户端的密钥（confidential 客户端，走 `client_secret_post`） |
| `MCP_OAUTH_CLIENT_METADATA_URL` | CIMD 的客户端元数据文档 URL（授权服务器支持时才用） |

## 允许的 host

`allowedHosts: ["*"]`：授权服务器由目标 MCP 服务器的元数据决定，没有固定域名
可列。SSRF 仍由宿主兜底：只允许 https（本地实验经 `AllowInternal` 例外），私网
与 loopback 解析一律拒绝。所有 OAuth 请求都由 `host.oauth` 发出，走的正是
同一条 allowlist/SSRF 检查链，插件里没有自己的 HTTP 客户端。

## 测试

```sh
cd plugins/mcp-oauth && npm test
```

插件源码在 Go 宿主的 moejs 运行时里执行；`test/oauth.e2e.mjs` 用
`agentfacade-plugin-test-sdk` 起本地假授权服务器，不访问外网。
