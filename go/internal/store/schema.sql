-- 直译自 TS 现行建表（本单不搬历史迁移代码，新库只建最终形状）：
--   旧 TS 版/lib/store/schema.ts:11-141 createTables（10 表）
--   旧 TS 版/lib/store/usage.ts:90-123  ensureTable（usage_event + 3 索引）
--   旧 TS 版/lib/catalog/aggregate.ts:90-132 ensureTables（aggregate_* 3 表 + 1 索引）
-- 列名/类型/默认值/主键与 TS 逐一对应；行内注释即来源行号。

-- 来源：schema.ts:11-18
-- data holds base64 ciphertext when enc_version=1 (schema v6); enc_version=0 rows are legacy plaintext awaiting migration or gateway_key HMAC rows
CREATE TABLE IF NOT EXISTS secrets (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  data        TEXT NOT NULL,
  updated_at  INTEGER NOT NULL,
  enc_version INTEGER NOT NULL DEFAULT 0,
  key_version INTEGER NOT NULL DEFAULT 1,
  nonce       BLOB,
  wrapped_dek BLOB,
  dek_nonce   BLOB
);
-- 来源：schema.ts:19-25
CREATE TABLE IF NOT EXISTS locks (
  id     TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  at     INTEGER NOT NULL
);
-- 来源：schema.ts:26-32
CREATE TABLE IF NOT EXISTS cache_entry (
  id   TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  at   INTEGER NOT NULL
);
-- plugin_store（任务 02）：插件经 host.store.account/plugin 读写的一行一键，
-- plugin_id+account_id+key 唯一定位（account_id 空落 '0' 即插件级）
CREATE TABLE IF NOT EXISTS plugin_store (
  plugin_id  TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '0',
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, account_id, key)
);
-- 来源：schema.ts:33-39
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 来源：schema.ts:42-53（「一行一个账号」，platform 为平台 id）
CREATE TABLE IF NOT EXISTS provider (
  id         TEXT PRIMARY KEY,
  platform   TEXT NOT NULL,
  alias      TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  weight     INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 来源：schema.ts:58-68（客户端会话 → 上游会话映射）
CREATE TABLE IF NOT EXISTS session_map (
  upstream          TEXT NOT NULL,
  client_session_id TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (upstream, client_session_id)
);
-- 来源：schema.ts:70-78（平台层生效策略，一行一个平台）
CREATE TABLE IF NOT EXISTS platform_policy (
  platform   TEXT PRIMARY KEY,
  policy     TEXT NOT NULL DEFAULT 'single',
  updated_at INTEGER NOT NULL
);
-- 来源：schema.ts:99-112（开放平台；models_auto 为留列不读写，见原注释）
-- id 是自增主键（行定位），route_address 是路由标识（原文本 id 列改名）：
-- 改路由地址时按 id 主键更新一行并级联文本引用，主键不变
CREATE TABLE IF NOT EXISTS platform (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  route_address      TEXT NOT NULL UNIQUE,
  label              TEXT NOT NULL,
  base_url           TEXT NOT NULL,
  models             TEXT NOT NULL DEFAULT '[]',
  models_auto        INTEGER NOT NULL DEFAULT 1,
  traits_from_common INTEGER NOT NULL DEFAULT 1,
  kind               TEXT NOT NULL DEFAULT '',
  plugin_id          TEXT NOT NULL DEFAULT '',
  enabled            INTEGER NOT NULL DEFAULT 1,
  bases              TEXT NOT NULL DEFAULT '{}',
  default_protocol   TEXT NOT NULL DEFAULT '',
  headers            TEXT NOT NULL DEFAULT '[]',
  plugin_ids         TEXT NOT NULL DEFAULT '[]',
  models_url         TEXT NOT NULL DEFAULT '',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
-- MCP server 独立表：完全自包含，不再与 platform 共用行（无 platform_id 外键）
-- MCP server 独立表：完全自包含，不再与 platform 共用行（无 platform_id 外键）
-- id 是自增主键（行定位），route_address 是路由标识（/mcp/{id}）；改名按主键更新一行并级联文本引用
CREATE TABLE IF NOT EXISTS mcp_server (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  route_address        TEXT NOT NULL UNIQUE,
  label                TEXT NOT NULL DEFAULT '',
  url                  TEXT NOT NULL DEFAULT '',
  auth_mode            TEXT NOT NULL DEFAULT 'api_key' CHECK (auth_mode IN ('api_key', 'oauth')),
  oauth_client_profile TEXT NOT NULL DEFAULT 'default',
  timeout_ms           INTEGER NOT NULL DEFAULT 30000 CHECK (timeout_ms > 0),
  max_response_bytes   INTEGER NOT NULL DEFAULT 10485760 CHECK (max_response_bytes > 0),
  enabled              INTEGER NOT NULL DEFAULT 1,
  builtin              INTEGER NOT NULL DEFAULT 0,
  headers              TEXT NOT NULL DEFAULT '[]',
  plugin_ids           TEXT NOT NULL DEFAULT '[]',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
-- 来源：schema.ts:122-129（人给模型的元数据，主键即读序）
CREATE TABLE IF NOT EXISTS platform_model_override (
  platform_id TEXT NOT NULL,
  model_id    TEXT NOT NULL,
  data        TEXT NOT NULL,
  PRIMARY KEY (platform_id, model_id)
);
-- 来源：schema.ts:134-140（账号冷却，过期惰性判定）
CREATE TABLE IF NOT EXISTS cooldown (
  provider_id TEXT PRIMARY KEY,
  until_ms    INTEGER NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL
);
-- 来源：无 TS 表对应——TS pins.ts 的钉住状态是进程内 Map（重启即忘，
-- 启动轮询一轮补回）。Go 侧按派单落盘：周期扫描步按「钱最先到期」
-- 钉住当前账号，routing 选路读这一行（TS balanceOrderOf 的 pinned 腿）。
-- 一行一个平台（platform 主键），account_id 是 provider 行 id。
CREATE TABLE IF NOT EXISTS platform_pin (
  platform    TEXT PRIMARY KEY,
  account_id  TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);
-- 来源：usage.ts:92-113（每条请求一行；day/hour 为本地时区拆分，写入时补）
CREATE TABLE IF NOT EXISTS usage_event (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                INTEGER NOT NULL,
  day               TEXT NOT NULL,
  hour              INTEGER NOT NULL,
  upstream_id       TEXT NOT NULL,
  upstream_model    TEXT NOT NULL,
  agent_model       TEXT NOT NULL,
  agent             TEXT NOT NULL,
  session_id        TEXT NOT NULL DEFAULT '',
  parent_session_id TEXT NOT NULL DEFAULT '',
  session_name      TEXT NOT NULL DEFAULT '',
  agent_name        TEXT NOT NULL DEFAULT '',
  client            TEXT NOT NULL,
  ok                INTEGER NOT NULL,
  status            INTEGER NOT NULL,
  prompt_tokens     INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
  latency_ms        INTEGER NOT NULL DEFAULT 0,
  error             TEXT NOT NULL DEFAULT '',
  upstream_status   INTEGER NOT NULL DEFAULT 0,
  upstream_message  TEXT NOT NULL DEFAULT ''
);
-- 来源：usage.ts:118-119,123
CREATE INDEX IF NOT EXISTS usage_event_ts ON usage_event (ts);
CREATE INDEX IF NOT EXISTS usage_event_upstream ON usage_event (upstream_id);
CREATE INDEX IF NOT EXISTS usage_event_session ON usage_event (session_id);
-- 来源：aggregate.ts:93-106（聚合路由公布模型，两个可空列无 DEFAULT）
CREATE TABLE IF NOT EXISTS aggregate_model (
  id                TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1,
  strategy          TEXT NOT NULL DEFAULT 'single',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  reasoning         INTEGER,
  tool_call         INTEGER,
  effort_options    TEXT,
  schedule_config   TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
-- 来源：aggregate.ts:108-119（外键 ON DELETE CASCADE —— 对应 connection.ts 的 foreign_keys=ON）
CREATE TABLE IF NOT EXISTS aggregate_target (
  model_id       TEXT NOT NULL,
  group_name     TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  weight         INTEGER NOT NULL DEFAULT 1,
  position       INTEGER NOT NULL DEFAULT 0,
  enabled        INTEGER NOT NULL DEFAULT 1,
  target_model   TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (model_id, group_name, upstream_model),
  FOREIGN KEY (model_id) REFERENCES aggregate_model(id) ON DELETE CASCADE
);
-- 来源：aggregate.ts:120
CREATE INDEX IF NOT EXISTS aggregate_target_model ON aggregate_target (model_id);
-- 来源：aggregate.ts:121-131
CREATE TABLE IF NOT EXISTS aggregate_usage (
  model_id       TEXT NOT NULL,
  group_name     TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  requests       INTEGER NOT NULL DEFAULT 0,
  succeeded      INTEGER NOT NULL DEFAULT 0,
  failed         INTEGER NOT NULL DEFAULT 0,
  prompt_tokens  INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  last_used_at   INTEGER NOT NULL,
  PRIMARY KEY (model_id, group_name, upstream_model)
);
-- 插件启停统一（2026-12-15 设计 §2.2）：一行一个已登记插件，state 一列是唯一开关真相。
-- source：本地扫描 'dir:<目录名>'，将来 GitHub 安装 'github:<owner/repo>'。
-- manifest：完整清单原文 JSON（platforms/mcps/webProviders/quota 全在里面）。
CREATE TABLE IF NOT EXISTS plugin (
  id         TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'off',
  manifest   TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- Responses previous_response_id 会话记录（第一阶段）：一行一个上游返回的
-- response id，记下产生它的 target（platform/account/dialect）与上一轮 id。
-- history 留给后续阶段保存 Responses item JSON（本阶段恒为空串）。
CREATE TABLE IF NOT EXISTS response_session (
  response_id          TEXT PRIMARY KEY,
  previous_response_id TEXT NOT NULL DEFAULT '',
  platform_id          TEXT NOT NULL DEFAULT '',
  account_id           TEXT NOT NULL DEFAULT '',
  dialect              TEXT NOT NULL DEFAULT '',
  history              TEXT NOT NULL DEFAULT '',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS response_session_account ON response_session (account_id);
CREATE INDEX IF NOT EXISTS response_session_platform ON response_session (platform_id);
-- chat cache keep（任务 #28）：一行一个被用户选为「缓存保持」的聊天会话，
-- heartbeat 时间与最近错误随行存；会话关闭归档时整行删除，历史不留痕。
CREATE TABLE IF NOT EXISTS chat_cache_keep (
  session_id        TEXT PRIMARY KEY,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL DEFAULT 0,
  next_heartbeat_at INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT NOT NULL DEFAULT ''
);
-- External harness session snapshots for cache keep: one row per external
-- session holds the last replayable request so a heartbeat can re-send its
-- prefix; headers hold only safe session-routing headers, never credentials.
CREATE TABLE IF NOT EXISTS external_session_snapshot (
  session_id TEXT PRIMARY KEY,
  model      TEXT NOT NULL DEFAULT '',
  dialect    TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '',
  headers    TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS external_session_snapshot_updated ON external_session_snapshot (updated_at);
-- Current session names (one row per session): the read-time truth for usage
-- labels and cache keep titles, upserted by POST /v1/session-meta and seeded
-- once from usage_event/snapshot history by backfillSessionNames.
CREATE TABLE IF NOT EXISTS session_name (
  session_id TEXT PRIMARY KEY,
  name       TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
-- Web search provider added rows: one row per added provider only. A
-- template-catalogue provider with no row here is simply not added;
-- enabled/aggregate/order describe the row itself. sort_order is 1..N over
-- enabled rows and 0 for disabled rows; rows keep ids the catalogue no
-- longer offers so a temporarily absent plugin provider keeps its state.
CREATE TABLE IF NOT EXISTS web_tool_provider (
  id         TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL DEFAULT 0,
  aggregate  INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
