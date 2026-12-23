# MCP OAuth 内置客户端档案

- 基线 HEAD 4ffc198 分支 feat/mcp-agentchat-websearch；本会话 cwd 即该检出，按任务书直接在此分支提交（harness 未另起隔离 worktree）
- 调研完成：旧字段 oauth_client_name 贯穿 proto/store/admin/agentchat/mcpoauth/web；DCR 缓存已绑 ClientName 与 RedirectURI，缺 Profile 绑定；回调仅静态 /mcp/oauth/callback
- 设计：独立叶子包 go/internal/mcpoauth/profile 定义三种档案，避免 store 与 mcpoauth 循环依赖；Begin 非 default 时登记活跃 /callback，Poll 终局注销
