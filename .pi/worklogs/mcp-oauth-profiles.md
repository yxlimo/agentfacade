# MCP OAuth 内置客户端档案 — 实现日志

分支：`feat/mcp-agentchat-websearch`
范围：`go/**`、`proto/**`、`web/src/**`、`web/.gen/**`（未触碰 e2e、docs/references）

## 拍板语义（任务书 + 中途更正）

- 字段更名：proto `oauth_client_name` → `oauth_client_profile`（McpServer 字段 15、Add 10、Update 9，JSON `oauthClientProfile`）；未知值 → InvalidArgument + `MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID`；省略默认 `default`，update 省略=保留显式空串=重置 `default`
- 档案收敛在 `go/internal/mcpoauth/profile`：`default`（AgentFacade，沿用 CIMD 条件）、`opencode`（client_name `opencode`、client_uri `https://opencode.ai`、固定 `http://127.0.0.1:<监听端口>/callback`、登录期间临时登记 `/callback`）、`claude-code`（client_name `Claude Code`、client_uri `https://claude.ai`）
- **更正（中途）**：claude-code 的回调可正常传域名，不强制 localhost、不登记活跃路径——redirect URI 完全沿用 default 逻辑（Origin → 配置 `MCP_OAUTH_REDIRECT_URI` → handoff loopback 回退），档案只改呈现身份；只有 opencode 使用固定回调 + 活跃路径登记
- DCR 缓存键不变（server+account+credential 指纹+配置摘要），缓存行新增 `profile` 绑定，加载时 Profile+ClientName+RedirectURI+issuer 全等才命中
- 活跃回调：opencode Begin 登记 state，Poll 到达 approved/failed 注销该 state，过期按 LoginWindow 在查询时修剪；多登录并存时任一 pending 存活整条路径存活；httpapi 仅在活跃时把 GET /callback 交给共享 OAuth callback handler，否则普通 404

## 改动

- proto + 生成物：`proto/agentfacade/admin/v1/admin.proto`、TS（mise run proto）与 Go（buf generate --template buf.gen.go.yaml）均已由现有工具在 /home/shay/go/bin + mise shims 重跑核对，工作树无生成物 diff（即生成物与当前 proto 一致，无手改残留）
- store：`schema.sql` 列默认值 `default`；迁移 `migrateOAuthClientProfile` 幂等搬运旧列（AgentFacade/空→default、opencode→opencode、Claude Code/claude-code→claude-code、其余→default）并落新列后删旧列，含 platform_split 重建路径
- admin：校验与机器码、proto 映射、Agent 层三态（省略合并为 nil）
- mcpoauth：Begin 按档案取 client_name/client_uri/redirect（opencode 覆盖、其余默认逻辑）、非默认跳过 CIMD、缓存 profile 绑定、活跃回调登记/注销/过期
- httpapi + cmd/server：`/callback` 门禁与 `ActiveCallbackPath` 接线
- agentchat：工具 schema 改为 `oauthClientProfile` enum（default/opencode/claude-code），系统提示同步
- web：API 字段、`Select` 三选项（默认（AgentFacade）/opencode/Claude Code）、zh/en 文案、admin-errors 映射

## 测试（新增/改写）

- `go/internal/mcpoauth/profile/profile_test.go`：三档案身份/回调/IsDefault/HasFixedCallback、Normalize、FromLegacyClientName
- `go/internal/store/mcp_oauth_profile_migration_test.go`：旧库六种旧值迁移结果、新列存在旧列消失、列默认值、迁移后新行默认、二次 Migrate 不再变形
- `go/internal/mcpoauth/mcpoauth_test.go`：opencode 跳过 CIMD 且 client_uri/redirect_uris/票据 redirect 正确、Profile 缓存命中、claude-code 走面板 Origin 回调且不开活跃路径、档案变更重注册三轮、缺 profile 的遗留缓存未命中、活跃回调生命周期（双登录并存、逐个注销、过期）
- `go/internal/admin/mcp_oauth_core_test.go`：server 档案 opencode 到达 DCR client_name 且 redirect_uri 为固定回调、/callback 活跃
- `go/internal/admin/mcp_test.go` + `agent_mcp_test.go`：档案 trim、默认、update 三态、未知档案 InvalidArgument+机器码（新增断言）
- `go/internal/store/mcp_test.go`、`platform_split_test.go`：profile 往返、空白重置、拆分默认
- `go/internal/httpapi/httpapi_oauth_profile_callback_test.go`：未激活 404、激活时 GET 交回调、非 GET 不进、注销后恢复 404
- `web/src/features/mcp/mcp.test.tsx`：Select 回填（opencode→改选 Claude Code→保存）、切模式保留、选回默认、新增预选默认并改选

## 变异验证（受控，改后还原并重跑绿）

- (a) profile 定义：opencode ClientName 改 AgentFacade → TestCoreMCPOAuthBeginPassesServerOAuthClientProfile 红；CallbackHost 改 localhost → TestBeginOpencodeProfileSkipsCIMDAndRegisters / TestActiveCallbackPathLifecycle / TestProfileDefinitionsPinIdentityAndCallback 红
- (b) 活跃回调：Poll 去掉注销 → TestActiveCallbackPathLifecycle 红（/callback 仍活跃）；httpapi 去掉活跃校验 → TestProfileCallbackPathGate 红（未激活 GET /callback 得 200）
- (c) 缓存绑定：去掉 `record.Profile != def.ID` 校验 → TestBeginLegacyCacheWithoutProfileReRegisters 红（TestBeginClientProfileChangeReRegisters 仍绿，因为 ClientName 绑定同时拦下——profile 绑定由遗留用例精确钉住）

## 门禁结果

- `go vet ./...`（CGO_ENABLED=0、FACADE_DATA_DIR=/tmp/facade-profile-tests）：通过
- `go test -count=1 ./...`（同环境）：21 包 ok，其余无测试文件
- `mise run check:web`：101 文件 / 866 用例全过
- `mise run privacy -- --all`：0 命中
- proto：`mise run proto` + `buf generate --template buf.gen.go.yaml` 重跑后 git status 无生成物 diff
- gofmt -l 无输出

## 未决/说明

- 未联网安装任何工具（protoc-gen-go/connect 在 /home/shay/go/bin 既有；首次安装动作后已停，未继续尝试）
- E2E 由 panel-e2e 角色并行处理，本日志不含 e2e 结论
- claude-code 与 default 在 redirect/CIMD 上仅以档案身份区分：非默认档案跳过 CIMD 走 DCR，缓存以 profile+client_name 双绑定
