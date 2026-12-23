# MCP OAuth 客户端档案 E2E（panel-e2e）

任务：按新黑盒契约（`oauthClientName` → `oauthClientProfile`，取值 default/opencode/claude-code）
迁移面板 MCP 与 MCP OAuth 两份 E2E。实现由并行 go-feature 角色写；本工单只写测试。

## 落点说明

- 本会话沙箱拒绝在 `~/.pi/worktrees/` 或仓库内新建 worktree（写权限外路径被拒），
  因此在当前检出分支 `feat/mcp-agentchat-websearch`（基于 HEAD 4ffc198）上直接改测试并提交，
  只提交 `e2e/tests/**` 与本日志；同工作区并行出现的 `go/**`、`proto/**` 改动不是本工单所为，未纳入提交。
- 未改生产代码、web/src、go、proto；未部署、未 push、未访问外网（假上游仍为测试进程内合成服务器）。

## 改动文件

- `e2e/tests/panel-mcp.e2e.ts`
  - `McpServerRow` 与读取器由 `oauthClientName/oauth_client_name` 迁到 `oauthClientProfile`；
    全文件已无 `oauthClientName` 残留（`grep -rn oauthClientName e2e/tests` 无输出）。
  - 隐藏判断由「按标签找不到算隐藏」收紧为：api_key 时弹窗只有 1 个 combobox（认证方式）、
    3 个 textbox（id/名字/地址）——档案若还是自由输入框会多出第 4 个文本框而红。
  - UI 用例重写：OAuth 时档案是第二个 combobox（Select），选项恰好 3 个
    （default 的中/英默认类文案、opencode、Claude Code）；选 opencode 保存后
    `ListMcpServers` 返回 `opencode`；编辑回显 opencode，显式选 default 保存落库 `default`；
    切回 API Key 控件消失且取消不保存；英文下选 Claude Code 保存落 `claude-code` 并回显。
    定位按 combobox 位置而非中英文标签原文，避免文案微调假红；但选项集合与落库值仍逐字钉死。
  - RPC 用例重写：Add 省略/空串 → `default`；Add opencode → `opencode`；
    Update 省略保持、空串重置 `default`、非空改写 `claude-code`；
    Add/Update 未知值 `bogus-profile` 均断 400 + `MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID`
    + InvalidArgument 信号，且被拒 Add 不建行、被拒 Update 不改存量。
- `e2e/tests/panel-mcp-oauth.e2e.ts`
  - `seedServer` 入参 `oauthClientName` → `oauthClientProfile`；全文件已无旧字段。
  - `approveAuthorization`/`completeLogin` 增加 `callbackPath` 选项：default 仍断言回跳面板
    `/mcp/oauth/callback`；档案模式断言回跳路径为 `/callback`。既有 default 用例不受影响。
  - 新增「OAuth 客户端档案与 DCR」用例：同一假授权服务器按阶段只放行一个 client_name，
    三档案逐个断言 DCR 请求体——
    default：`client_name=AgentFacade`、`redirect_uris=[面板 origin /mcp/oauth/callback]`；
    opencode：`client_name=opencode`、`client_uri=https://opencode.ai`、
    `redirect_uris=[http://127.0.0.1:<PANEL_PORT>/callback]`，且 client_id 来自注册而非 CIMD URL；
    claude-code：`client_name=Claude Code`、`client_uri=https://claude.ai`、
    `redirect_uris=[http://localhost:<PANEL_PORT>/callback]`。
    每档案登录完成后真入口 tools/list 200 且上游收到签发 token。
  - 新增「档案改动使注册缓存失效」用例：opencode 两次登录只注册一次、client_id 不变；
    改 claude-code（白名单只放新名）后必须重新注册、新 client_id、新 redirect_uri。
  - 新增「/callback 不常驻」用例：无 pending 时 GET /callback 为 404；
    opencode 登录期间按注册地址真实回跳被接受并完成登录，完成后 /callback 为 404；
    claude-code 登录被伪造 state 回调拒绝（≥400 且非 404，证明当时路由在）、
    登录转为非 pending 的失败态后 /callback 为 404。

## 实跑与结果

- `mise run test:panel:e2e:typecheck`：通过（无输出，重复跑一次并以结束标记确认退出正常）。
- `mise run test:panel:e2e -- --grep oauth_client_profile`：未跑到用例本身——
  E2E 目标在构建 Go 网关时失败：`internal/mcpoauth/mcpoauth.go:27:2: open
  ~/.cache/go-build/…: permission denied`，报 `APP_UNREACHABLE`、0 个用例执行。
  沙箱内 Go 构建缓存目录不可写（换 `GOCACHE` 到 `e2e/.e2e/gocache` 后仍走原缓存路径，无效）。
  这是基础设施红，不是测试红；待实现合入后由主代理在无沙箱环境跑目标 `--grep` 验证。
- 因此本轮未拿到「旧实现上红、新实现上绿」的实跑证据，红/绿只能在合入后确认：
  旧实现下预期红点为——`oauthClientProfile` 不被识别时落库断言得不到 opencode/claude-code，
  未知值不会报 `MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID`，opencode/claude-code 的
  DCR client_uri/redirect_uris 与 /callback 临时路由均不存在。

## 未决项

- 档案 Select 的标签原文（中「OAuth 客户端档案」/ 英「OAuth client profile」预期）未在本工单钉死：
  契约只给了字段名与选项取值，UI 定位按位置。若实现选了别的标签文案，本套用例不受影响；
  若主代理想钉标签，需在合入时补一条按标签定位的断言。
- default 选项显示文案按「default/默认、Default」双语正则容忍（断言其存在且被选中回显），
  具体文案以实现为准；opencode 与 Claude Code 两项逐字钉死。
- 登录失败子场景以「伪造 state 回调后登录会话离开 pending」作为失败终止判据；
  若实现对伪造 state 只回拒绝而不终结登录会话，该子断言会红，需按实现语义在合入时复核。
- `/callback` 在 pending 期间的伪造 state 响应码只断「≥400 且非 404」，未钉死具体码。
