// Command server is the AgentFacade gateway binary (minimal vertical
// slice): it serves internal/httpapi (three client entries → ir → one
// upstream) and nothing more yet.
//
// Config is read directly from the environment as a placeholder:
// config.Load (internal/config) is being written in the cross-cutting
// order and does not exist in this worktree yet. Replacement point: once
// config.Load lands, loadConfig below is replaced by
// cfg := config.Load(...), the fields map onto cfg (port, data dir,
// upstream), and the logger comes from logx instead of slog.NewTextHandler.
// The env names already follow the planned config keys, so the swap is
// mechanical.
//
// Env (placeholder config surface):
//
//	ROUTER_PORT              listen port (testharness sets it; default 6450,
//	                         the TS router-proxy default)
//	FACADE_DATA_DIR          data dir (default: $FACADE_DATA_DIR, else
//	                         ~/.agentfacade; never /data implicitly here —
//	                         see dataDir below)
//	FACADE_UPSTREAM_BASE     single placeholder upstream base URL
//	FACADE_UPSTREAM_DIALECT  upstream dialect: chat|responses|anthropic|gemini
//	                         (default chat)
//	FACADE_UPSTREAM_PATH     upstream path override (default per dialect)
//	FACADE_UPSTREAM_API_KEY  bearer key sent to the upstream when set
//
// Routing injection point: FACADE_UPSTREAM_* below fills exactly one
// pipeline.Upstream. When internal/routing is wired, this env read is
// replaced by a Selector that resolves each request to an Upstream and
// httpapi.Server.UpstreamFunc supplies it per request; pipeline and
// httpapi handler code do not change.
//
// testharness alignment: StartGateway requires (①) GET /health → 200 and
// (②) the ownership probe: POST
// /agentfacade.admin.v1.AdminService/__harness_probe__ with Bearer
// <token in <dataDir>/admin-token> → 404 "unimplemented". This binary
// therefore ensures <dataDir>/admin-token exists at startup (TC
// lib/admin/token.ts shape: 32 random bytes hex, 0600, generated once)
// and hands the same token to httpapi.Server.AdminToken.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"agentfacade/internal/admin"
	"agentfacade/internal/config"
	"agentfacade/internal/dialect"
	"agentfacade/internal/httpapi"
	"agentfacade/internal/logx"
	"agentfacade/internal/mcp"
	"agentfacade/internal/mcpoauth"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/routing"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

const (
	defaultPort     = 6450
	adminTokenFile  = "admin-token"
	adminTokenBytes = 32
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintln(os.Stderr, "config:", err)
		os.Exit(1)
	}
	log := logx.New(cfg.LogLevel)
	if err := run(log, cfg); err != nil {
		log.Error("server exited", "error", err.Error())
		os.Exit(1)
	}
}

func run(log *slog.Logger, appCfg *config.Config) error {
	cfg := loadConfig(appCfg)
	if err := os.MkdirAll(cfg.dataDir, 0o700); err != nil {
		return fmt.Errorf("create data dir %s: %w", cfg.dataDir, err)
	}
	token, err := ensureAdminToken(cfg.dataDir)
	if err != nil {
		return err
	}

	up := pipeline.Upstream{
		Base:    cfg.upstreamBase,
		Dialect: cfg.upstreamDialect,
		Client:  &http.Client{Timeout: 0}, // no client timeout: Streams are long-lived
		APIKey:  cfg.upstreamAPIKey,
		Path:    cfg.upstreamPath,
	}

	// Routing assembly: store provider rows (read-only) resolve into
	// candidates; the env upstream stays as the single-candidate
	// fallback when no provider row resolves. Store failure degrades
	// to env-only routing rather than refusing to serve.
	st, err := store.Open(cfg.dataDir)
	if err != nil {
		log.Warn("store open failed; env-only routing", "error", err.Error())
	} else {
		defer st.Close()
		if merr := st.Migrate(context.Background()); merr != nil {
			log.Warn("store migrate failed; env-only routing", "error", merr.Error())
			st.Close()
			st = nil
		}
	}
	if st != nil {
		if serr := admin.SeedBuiltinWebTools(context.Background(), st); serr != nil {
			log.Warn("builtin web-tools seed failed", "error", serr.Error())
		}
	}
	fallback := pipeline.Target{BaseURL: cfg.upstreamBase, Dialect: cfg.upstreamDialect, Path: cfg.upstreamPath, APIKey: cfg.upstreamAPIKey, Weight: 1}
	catalog := &pipeline.Catalog{Fallback: &fallback}
	if st != nil {
		catalog.Providers = st
		catalog.Platforms = st
		catalog.Aggregates = st
		catalog.Pins = st
	}

	var webConfig webaccess.Config
	webOpts := webaccess.Options{Logger: log}
	if st != nil {
		webConfig = st
		webOpts.ProviderStates = webToolProviderStateLister{st: st}
	}
	webOpts.Config = webConfig
	webTools := webaccess.NewService(webOpts)
	// Plugin host startup assembly （设计 §2.3，顺序固定）:
	//   ① 扫本地 plugins/ 登记 plugin 表（新行 source=dir:<目录名>、state=off、
	//      manifest=清单原文；已有行只更新 source/manifest，不覆盖用户开关）
	//   ② 全部编译登记（只要识别到插件就编，off 也编、能力可读）
	//   ③ 按表 state 分登记态（active 调得动、off 只登记）
	//   ④ 启用中的模拟端插件补播种行
	// 实现上 ①在②之后落库：manifest.id 只能编译后知道，登记行因此在 Scan
	// 之后按编译结果写；对外的登记态在 Scan 返回时（PluginStates 预填）已经
	// 按表分好，面板在 ①落库之前看到的也只有表里的行——顺序语义不变。
	// Scan failure never refuses serving: the static path keeps working
	// without plugins.
	var host *pluginrt.Host
	hostOpts := pluginrt.HostOptions{
		Logger:        log,
		AllowInternal: true, // local upstreams in dev/smoke; prod allowlist tightens later
	}
	hostOpts.ConfigGet = pluginConfigGet(st, func() *pluginrt.Host { return host })
	hostOpts.SecretConfigKeys = webaccess.SecretConfigKeys()
	var tableStates map[string]pluginrt.State
	if st != nil {
		// GAP-3: plugins read their account-scoped state through
		// host.store host.store; without a store every read misses and the
		// quota faces collapse to unknown.
		hostOpts.Store = pluginStoreOf(st)
		tableStates = pluginTableStates(context.Background(), st)
		hostOpts.PluginStates = tableStates
	}
	host = pluginrt.NewHost(pluginsDirs(cfg.dataDir), hostOpts)
	pipe := &pipeline.Pipe{Upstream: up, Host: host, Search: pipeline.NewWebAccessSearcher(webTools)}
	extraPluginPaths := pluginSourcePaths(context.Background(), cfg.dataDir, st, log)
	if serr := host.ScanWithPaths(context.Background(), extraPluginPaths); serr != nil {
		log.Warn("plugin scan failed; static forwarding only", "error", serr.Error())
	} else {
		log.Info("plugins scanned", "count", len(host.List()))
		// Plugin search providers join the directory through a live bridge
		// function, so enabling, disabling or reloading a webSearch plugin is
		// visible to the very next web_search call without a restart.
		bridge := newPluginSearchBridge(host, log)
		webTools.SetPluginProviders(bridge.Providers)
		for _, pid := range bridge.QuarantineConflicts(context.Background()) {
			if st != nil {
				if err := st.SetPluginRowState(context.Background(), pid, string(pluginrt.StateOff)); err != nil {
					log.Warn("plugin web-search conflict row state persist failed", "plugin", pid, "error", err.Error())
				}
			}
		}
	}
	// Catalog wiring: the host answers forward-existence (a platform row
	// whose plugin only exports quota/login must stay on the static
	// forward path), and the store reads each account's inference key
	// so that direct path sends the account's real Authorization.
	catalog.Hooks = host
	if st != nil {
		catalog.Keys = st
		// SESSION_HEADER 设置面（env > DB）：Catalog 构建 Target 时解析
		// 并盖章到每个 Target.custom 会话头（pipeline session.go）。
		catalog.Config = st
	}
	if st != nil {
		registerScannedPlugins(context.Background(), st, host, pluginsDirs(cfg.dataDir), cfg.dataDir, log)
		pruneSeededPlatformsWithoutForward(context.Background(), st, host, log)
		seedActivePluginPlatforms(context.Background(), st, host, log)
		if err := admin.BackfillPlatformPluginIDs(context.Background(), st, host); err != nil {
			log.Warn("platform plugin backfill failed", "error", err.Error())
		}
	}
	// One shared core OAuth service: the admin login face begins and
	// polls oauth-mode MCP logins through it, and the MCP proxy reads
	// headers and refreshes through the same instance, so session
	// writes and reads can never disagree about the storage spelling
	// MCP_OAUTH_* keys resolve env > DB config, the order the plugin
	// host's config.get used, and resolve per call so a settings change
	// applies without a restart
	var mcpOAuthStore mcpoauth.Store
	if st != nil {
		mcpOAuthStore = st
	}
	mcpOAuthSvc := mcpoauth.NewService(mcpoauth.Options{
		// The handoff-only loopback fallback carries the listen port explicitly
		// because some authorization servers reject a portless redirect URI
		LoopbackRedirectURI: fmt.Sprintf("http://localhost:%d/mcp/oauth/callback", cfg.port),
		Store:               mcpOAuthStore,
		Config: func(ctx context.Context, key string) string {
			if v := strings.TrimSpace(os.Getenv(key)); v != "" {
				return v
			}
			if st != nil {
				if v, found, err := st.GetConfigValue(ctx, key); err == nil && found {
					return v
				}
			}
			return ""
		},
	})
	svc := admin.NewService(admin.Server{
		Token:     token,
		Providers: st,
		Plugins:   host,
		Catalog:   catalog,
		MCPOAuth:  mcpOAuthSvc,
	})
	// 发布目录播种（catalog_refresh.go）：库里已有的平台目录先挂上
	// Published（平台 id + 每个完整模型名 → 该平台账号 Targets），
	// 启动轮询再刷新。失败只打 WARN（SeedCatalogAtStartup 内部记）。
	svc.SeedCatalogAtStartup(context.Background())
	// First complete web-search provider catalogue sync: plugin scan and
	// registration above are done, so the catalogue covers built-ins plus
	// every registered plugin and legacy config state migrates by plugin
	// id. A failure only logs here; dispatch then fails closed on the
	// still-empty table instead of serving the offline defaults.
	if st != nil {
		if err := svc.SeedWebToolProviderCatalogueAtStartup(context.Background()); err != nil {
			log.Warn("web tool provider catalogue seed failed; search fails closed until a sync succeeds", "error", err.Error())
		}
	}
	adminPath, adminHandler := admin.NewServerForService(svc)
	// MCP proxy reads platforms/accounts through the same store as the
	// gateway. Build a typed nil when the store is disabled so the proxy
	// answers upstream_unavailable instead of panicking.
	var mcpStore mcp.Store
	if st != nil {
		mcpStore = st
	}
	// The MCP proxy authenticates oauth servers through the gateway-core
	// OAuth service and the public callback leg is answered by the
	// admin service, which owns the pending login cache
	mcpProxy := mcp.NewProxy(mcpStore, log, nil)
	mcpProxy.MCPOAuth = mcpOAuthSvc
	if host != nil {
		mcpProxy.Transforms = host
	}
	srv := &httpapi.Server{
		Pipe:                       pipe,
		Upstream:                   up,
		Routing:                    catalog,
		Models:                     modelsListerOf(svc),
		AggregateModels:            aggregateListerOf(svc),
		AdminToken:                 token,
		MCP:                        mcpProxy,
		MCPOAuthCallback:           svc.HandleMCPOAuthCallback,
		MCPOAuthActiveCallbackPath: mcpOAuthSvc.ActiveCallbackPath,
		McpServers:                 mcpServerListerOf(st),
		WebTools:                   webTools,
		PanelDist:                  panelDistDir(),
		RoutingSelector:            routingSelectorOf(st, log),
		Usage:                      usageRecorderOf(st),
		ExternalSessions:           externalSessionRecorderOf(st),
		ResponseSessions:           responseSessionStoreOf(st),
		Logger:                     log,
		ResponseHistoryEnabledOf:   func(context.Context) bool { return responsesHistoryCacheEnabledOf(st) },
		// /health wiring: store rows feed the platform/account tables;
		// admin's runtime-equivalent read face (benefits lastRun, quota
		// probes, credential slots, snapshot round state) comes through
		// the adapter; auth mirrors TS requireApiKey(). Nil Store/Admin
		// answer honest empties.
		Store:           st,
		Admin:           healthAdminOf(svc),
		RequireAPIKeyOf: func(context.Context) bool { return requireAPIKeyOf(st) },
		GatewayAPIKeysOf: func(ctx context.Context) []string {
			if st == nil {
				return nil
			}
			return admin.GatewayAPIKeys(ctx, st)
		},
		HealthCacheMaxAgeMs: healthCacheIntervalOf(st).Milliseconds(),
		// Routing injection point: catalog candidates + Selector
		// resolve per request in httpapi; the static Upstream above
		// stays as the no-catalog/no-candidate fallback.
	}
	chatService := newAgentChatService(
		svc, st, host, webTools, catalog, pipe, routingSelectorOf(st, log), up,
		cfg.dataDir, cfg.port, log,
	)
	srv.Chat = chatService
	srv.SelfMCP = chatService.SelfMCPHandler()
	srv.ChatCompact = chatService.CompactHandler()
	srv.ChatSessions = chatService.SessionsHandler()
	srv.ChatCacheKeep = chatService.CacheKeepHandler()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, adminPath) && !strings.HasSuffix(r.URL.Path, "/__harness_probe__") {
			adminHandler.ServeHTTP(w, r)
			return
		}
		srv.Handler().ServeHTTP(w, r)
	})
	httpSrv := &http.Server{
		Addr:    fmt.Sprintf(":%d", cfg.port),
		Handler: handler,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	// Periodic quota snapshot sweeper (TS periodic's snapshot step): one
	// full refresh right away, then every HEALTH_CACHE_MS; PERIODIC_ENABLED
	// gates it (TS periodicEnabled, startup read). Stops with ctx.
	if svc != nil && st != nil && periodicEnabledOf(st) {
		sweeperInterval := healthCacheIntervalOf(st)
		stopSweeper := admin.StartQuotaSweeper(ctx, svc, sweeperInterval)
		defer stopSweeper()
		log.Info("quota sweeper started", "interval_ms", sweeperInterval.Milliseconds())
	}
	// 模型目录自动拉 sweeper（TS bootstrap 启动轮询 + periodic 的
	// 目录步）：启动立即一轮，之后按同一 HEALTH_CACHE_MS 周期；
	// 内部只拉过期（30min）且有推理 key 的方言族平台，失败退避
	// 5 分钟、只打 WARN 不带进程。写回后同步重播 Published。
	if svc != nil && st != nil && periodicEnabledOf(st) {
		catalogInterval := healthCacheIntervalOf(st)
		stopCatalog := admin.StartCatalogSweeper(ctx, svc, catalogInterval)
		defer stopCatalog()
		log.Info("catalog sweeper started", "interval_ms", catalogInterval.Milliseconds())
	}
	// Periodic five-step runner (TS periodic's refresh/benefits/claim/
	// scan/cooldown steps): one 60s tick, each step on its own interval
	// (benefits 1h default, claim 30min, scan+cooldown 5min — env
	// BENEFITS_INTERVAL_MS / ZCODE_CLAIM_INTERVAL_MS override, TS
	// configNumber order). Same PERIODIC_ENABLED gate and ctx life as
	// the quota sweeper above; the snapshot step stays with the sweeper.
	if svc != nil && st != nil && periodicEnabledOf(st) {
		stopPeriodic := admin.StartPeriodic(ctx, svc, admin.PeriodicOptions{
			BenefitsInterval: benefitsIntervalOf(st),
			ClaimInterval:    claimIntervalOf(st),
		})
		defer stopPeriodic()
		log.Info("periodic runner started")
	}
	// Chat cache keep heartbeats (task #28): kept sessions replay their
	// context through the model path on the cache-keep interval so the
	// upstream prompt cache stays warm. Stops with the process ctx.
	if st != nil {
		stopCacheKeep := chatService.StartCacheKeepScheduler(ctx)
		defer stopCacheKeep()
		log.Info("chat cache keep scheduler started")
	}
	errCh := make(chan error, 1)
	go func() {
		log.Info("listening", "addr", httpSrv.Addr, "data_dir", cfg.dataDir,
			"upstream_base", emptyAs(up.Base, "(unset)"), "upstream_dialect", string(up.Dialect))
		errCh <- httpSrv.ListenAndServe()
	}()

	select {
	case <-ctx.Done():
		log.Info("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return httpSrv.Shutdown(shutdownCtx)
	case err := <-errCh:
		if err != nil && !errorsIs(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func errorsIs(err, target error) bool {
	for err != nil {
		if err == target {
			return true
		}
		type unwrap interface{ Unwrap() error }
		u, ok := err.(unwrap)
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

func emptyAs(s, alt string) string {
	if s == "" {
		return alt
	}
	return s
}

type configPlaceholder struct {
	port            int
	dataDir         string
	upstreamBase    string
	upstreamDialect dialect.Dialect
	upstreamPath    string
	upstreamAPIKey  string
}

// loadConfig reads the placeholder env surface. Replace with config.Load
// when the cross-cutting order lands (see package doc).
func loadConfig(appCfg *config.Config) configPlaceholder {
	cfg := configPlaceholder{
		port:            appCfg.Port,
		dataDir:         appCfg.DataDirPath(),
		upstreamBase:    strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_BASE")),
		upstreamDialect: upstreamDialectOf(os.Getenv("FACADE_UPSTREAM_DIALECT")),
		upstreamPath:    strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_PATH")),
		upstreamAPIKey:  strings.TrimSpace(os.Getenv("FACADE_UPSTREAM_API_KEY")),
	}
	return cfg
}

func envInt(key string, def int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

// healthCacheIntervalOf resolves the snapshot sweeper interval (TS
// HEALTH_CACHE_MS): env > DB override > 300000 default — the same
// resolveSetting order system.go uses for the panel-facing setting.
func healthCacheIntervalOf(st *store.Store) time.Duration {
	if v := strings.TrimSpace(os.Getenv("HEALTH_CACHE_MS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Millisecond
		}
	}
	if st != nil {
		if rows, err := st.ListConfigRows(context.Background()); err == nil {
			for _, r := range rows {
				if r.Key == "HEALTH_CACHE_MS" {
					if n, err := strconv.Atoi(strings.TrimSpace(r.Value)); err == nil && n > 0 {
						return time.Duration(n) * time.Millisecond
					}
				}
			}
		}
	}
	return 5 * time.Minute
}

// intervalMsOf reads one step interval (ms): env > DB override >
// default — the same resolveSetting order healthCacheIntervalOf uses.
func intervalMsOf(st *store.Store, key string, def time.Duration) time.Duration {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Millisecond
		}
	}
	if st != nil {
		if rows, err := st.ListConfigRows(context.Background()); err == nil {
			for _, r := range rows {
				if r.Key == key {
					if n, err := strconv.Atoi(strings.TrimSpace(r.Value)); err == nil && n > 0 {
						return time.Duration(n) * time.Millisecond
					}
				}
			}
		}
	}
	return def
}

// benefitsIntervalOf resolves BENEFITS_INTERVAL_MS (TS benefits.ts
// configNumber default 3600000 = 1h).
func benefitsIntervalOf(st *store.Store) time.Duration {
	return intervalMsOf(st, "BENEFITS_INTERVAL_MS", time.Hour)
}

// claimIntervalOf resolves ZCODE_CLAIM_INTERVAL_MS (TS auto-claim.ts
// configNumber default 30*60_000 = 30min).
func claimIntervalOf(st *store.Store) time.Duration {
	return intervalMsOf(st, "ZCODE_CLAIM_INTERVAL_MS", 30*time.Minute)
}

// modelsListerOf adapts admin's ListModels onto httpapi's
// ModelsLister face (admin.PublishedModelInfo → httpapi.ModelInfo 按
// 字段搬；Traits 是 map[string]any 同型）。svc 为 nil 时回答 nil。
// aggregateListerOf adapts admin's aggregate catalog read face onto
// httpapi's AggregateCatalogLister (root /v1/models published models).
type aggregateListerAdapter struct {
	svc interface {
		ListAggregateCatalog(context.Context) []admin.AggregateCatalogEntry
	}
}

func aggregateListerOf(svc interface {
	ListAggregateCatalog(context.Context) []admin.AggregateCatalogEntry
}) httpapi.AggregateCatalogLister {
	if svc == nil {
		return nil
	}
	return aggregateListerAdapter{svc: svc}
}

func (a aggregateListerAdapter) ListAggregateCatalog(ctx context.Context) []httpapi.AggregateCatalogEntry {
	raw := a.svc.ListAggregateCatalog(ctx)
	out := make([]httpapi.AggregateCatalogEntry, 0, len(raw))
	for _, e := range raw {
		out = append(out, httpapi.AggregateCatalogEntry{
			ID: e.ID, Display: e.Display, OwnedBy: e.OwnedBy, Created: e.Created,
			Reasoning: e.Reasoning, ToolCall: e.ToolCall,
			ContextWindow: e.ContextWindow, MaxOutputTokens: e.MaxOutputTokens,
			Efforts: e.Efforts, ModalitiesIn: e.ModalitiesIn, ModalitiesOut: e.ModalitiesOut,
			Cost: e.Cost,
		})
	}
	return out
}

type modelsListerAdapter struct {
	svc interface {
		ListSeededModels(context.Context) []admin.PublishedModelInfo
	}
}

func modelsListerOf(svc interface {
	ListSeededModels(context.Context) []admin.PublishedModelInfo
}) httpapi.ModelsLister {
	if svc == nil {
		return nil
	}
	return modelsListerAdapter{svc: svc}
}

func (a modelsListerAdapter) ListModels(ctx context.Context) []httpapi.ModelInfo {
	raw := a.svc.ListSeededModels(ctx)
	out := make([]httpapi.ModelInfo, 0, len(raw))
	for _, m := range raw {
		out = append(out, httpapi.ModelInfo{
			ID: m.ID, Display: m.Display, OwnedBy: m.OwnedBy,
			Created: m.Created, Traits: m.Traits, HasTraits: m.HasTraits,
		})
	}
	return out
}

// periodicEnabledOf resolves PERIODIC_ENABLED (TS periodicEnabled, a
// startup read): env > DB override > default on.
func periodicEnabledOf(st *store.Store) bool {
	if v, ok := os.LookupEnv("PERIODIC_ENABLED"); ok {
		return parsePeriodicFlag(v)
	}
	if st != nil {
		if rows, err := st.ListConfigRows(context.Background()); err == nil {
			for _, r := range rows {
				if r.Key == "PERIODIC_ENABLED" {
					return parsePeriodicFlag(r.Value)
				}
			}
		}
	}
	return true
}

func parsePeriodicFlag(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	return true
}

func upstreamDialectOf(s string) dialect.Dialect {
	switch dialect.Dialect(strings.TrimSpace(strings.ToLower(s))) {
	case dialect.DialectResponses:
		return dialect.DialectResponses
	case dialect.DialectAnthropic:
		return dialect.DialectAnthropic
	case dialect.DialectGemini:
		return dialect.DialectGemini
	default:
		return dialect.DialectChat
	}
}

// ensureAdminToken returns the existing <dataDir>/admin-token or creates
// it (32 random bytes, hex, 0600) — the TS lib/admin/token.ts shape.
func ensureAdminToken(dir string) (string, error) {
	path := filepath.Join(dir, adminTokenFile)
	if b, err := os.ReadFile(path); err == nil {
		if tok := strings.TrimSpace(string(b)); tok != "" {
			return tok, nil
		}
	}
	buf := make([]byte, adminTokenBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate admin token: %w", err)
	}
	tok := hex.EncodeToString(buf)
	if err := os.WriteFile(path, []byte(tok+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write admin token: %w", err)
	}
	_ = os.Chmod(path, 0o600)
	return tok, nil
}

// panelDistDir resolves the built panel directory handed to httpapi:
// $FACADE_PANEL_DIST when set, else the repo's web/dist relative to the
// working directory (worktree root when run from there — the TS
// hasWebDist gate: no index.html there means no panel routes at all,
// and the API keeps working the same).
func panelDistDir() string {
	if v := strings.TrimSpace(os.Getenv("FACADE_PANEL_DIST")); v != "" {
		if st, err := os.Stat(filepath.Join(v, "index.html")); err == nil && !st.IsDir() {
			return v
		}
		return ""
	}
	candidate := filepath.Join("web", "dist")
	if st, err := os.Stat(filepath.Join(candidate, "index.html")); err == nil && !st.IsDir() {
		return candidate
	}
	return ""
}

// pluginsDirs lists the plugin scan directories: FACADE_PLUGINS_DIR
// (colon-separated) first when set, then ./plugins relative to the
// working directory and relative to the data dir's parent (the repo
// root when dataDir is <root>/.agentfacade or similar). Missing dirs
// are tolerated by Scan (warned, static path unaffected).
func pluginsDirs(dataDir string) []string {
	var dirs []string
	if v := strings.TrimSpace(os.Getenv("FACADE_PLUGINS_DIR")); v != "" {
		for _, d := range filepath.SplitList(v) {
			if d != "" {
				if st, err := os.Stat(d); err == nil && st.IsDir() {
					dirs = append(dirs, d)
				}
			}
		}
	}
	if st, err := os.Stat(filepath.Join("plugins")); err == nil && st.IsDir() {
		dirs = append(dirs, filepath.Join("plugins"))
	}
	if present := filepath.Join(dataDir, "plugins"); func() bool { st, err := os.Stat(present); return err == nil && st.IsDir() }() {
		dirs = append(dirs, present)
	}
	return dirs
}

// pluginStoreOf adapts the plugin host.store face to the gateway store
// (GAP-3): host.store.get(key) reads cache row "<accountID>:<key>" for
// plugin-private keys (salt, claims, catalog snapshots), while the
// secret-shaped ids plugins use for credentials (`session:provider:*`,
// `key:provider:*`) are mirrored into the secrets table the admin panel
// and routing read. Get prefers the secrets row for those ids and falls
// back to the legacy cache copy; Set updates both (a JSON null clears
// the secrets row, matching plugin clearSession); non-secret keys stay
// cache-only. The row id keeps different accounts' same-named keys
// apart; Get of a missing row resolves empty (hostapi maps empty to
// null).
type pluginStore struct{ st *store.Store }

func pluginStoreOf(st *store.Store) pluginrt.StoreIface { return pluginStore{st: st} }

func pluginSecretKindOf(key string) string {
	switch {
	case strings.HasPrefix(key, "session:provider:"):
		return "session"
	case strings.HasPrefix(key, "key:provider:"):
		if strings.HasSuffix(key, ":key") {
			return "key"
		}
		return "account"
	default:
		return ""
	}
}

func (s pluginStore) Get(ctx context.Context, accountID, key string) (json.RawMessage, error) {
	if pluginSecretKindOf(key) != "" {
		sec, ok, err := s.st.GetSecret(ctx, key)
		if err != nil {
			return nil, err
		}
		if ok {
			return json.RawMessage(sec.Data), nil
		}
	}
	row, ok, err := s.st.GetCache(ctx, accountScopedKey(accountID, key))
	if err != nil || !ok {
		return nil, err
	}
	return json.RawMessage(row.Data), nil
}

func (s pluginStore) Set(ctx context.Context, accountID, key string, v json.RawMessage) error {
	if kind := pluginSecretKindOf(key); kind != "" {
		trimmed := strings.TrimSpace(string(v))
		if trimmed == "" || trimmed == "null" {
			if _, err := s.st.DeleteSecret(ctx, key); err != nil {
				return err
			}
		} else if err := s.st.SetSecret(ctx, key, kind, trimmed); err != nil {
			return err
		}
	}
	return s.st.SetCache(ctx, accountScopedKey(accountID, key), string(v))
}

func accountScopedKey(accountID, key string) string {
	if accountID == "" {
		return key
	}
	return accountID + ":" + key
}

// routingSelectorOf wires the binary's routing selector (GAP-2).
// The root route has always been fallback+RootDegradeAll; when
// any platform carries the expiry_first policy the selector
// becomes OrderExpiry with the same degrade set (every failure
// except client-gone moves on — the root predicate), and the
// KeyProvider ranks candidates by their balance snapshot:
// quota:<accountId> cache rows written by the quota sweeper.
// A candidate whose snapshot is missing, unparseable, or
// carries no readable expiry reads unknown (ok=false) and
// ranks behind every readable one — unknown ≠ broke, per the
// routing.OrderExpiry contract. The policy word is read at
// startup: a platform flipped to expiry_first takes effect on
// the next gateway restart (the selector is process-wide; a
// per-request policy read belongs with the per-platform policy
// engine, not this root-route seam).
func routingSelectorOf(st *store.Store, log *slog.Logger) routing.Selector {
	base := pipeline.DefaultRoutingSelector()
	if st == nil {
		return base
	}
	policies, err := st.ListPlatformPolicies(context.Background())
	if err != nil {
		if log != nil {
			log.Warn("routing: platform policy read failed; fallback selector", "error", err.Error())
		}
		return base
	}
	hasExpiry := false
	for _, p := range policies {
		if p == "expiry_first" {
			hasExpiry = true
			break
		}
	}
	if !hasExpiry {
		return base
	}
	return routing.Selector{
		Order:    routing.OrderExpiry,
		Degrade:  routing.RootDegradeAll,
		Affinity: routing.AffinityOff,
		Pinned: func(c routing.Candidate) bool {
			return expiryPinnedOf(st, c)
		},
		KeyProvider: func(c routing.Candidate) (float64, bool) {
			return expiryKeyOf(st, c, log)
		},
	}
}

// expiryKeyOf reads one candidate's expiry ranking key from its
// quota snapshot. The key is the balance's next-expiry moment
// (small = expires sooner = picked sooner, TS orderByBalance);
// a balance with nothing expiring reads the far-future sentinel
// so it ranks behind every expiring one but ahead of unknowns.
func expiryKeyOf(st *store.Store, c routing.Candidate, log *slog.Logger) (float64, bool) {
	tgt, ok := c.Payload.(pipeline.Target)
	if !ok || tgt.AccountRef == "" {
		return 0, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	row, found, err := st.GetCache(ctx, "quota:"+tgt.AccountRef)
	if err != nil {
		if log != nil {
			log.Warn("routing: quota snapshot read failed; candidate ranks unknown",
				"account", tgt.AccountRef, "error", err.Error())
		}
		return 0, false
	}
	if !found {
		return 0, false
	}
	var probe struct {
		State   string `json:"state"`
		Balance *struct {
			Lots []struct {
				ExpiresAt int64 `json:"expiresAt"`
			} `json:"lots"`
		} `json:"balance"`
	}
	if err := json.Unmarshal([]byte(row.Data), &probe); err != nil {
		return 0, false
	}
	if probe.Balance == nil || probe.State != "ok" {
		return 0, false
	}
	// The key is the earliest expiring lot (small = expires sooner =
	// picked sooner, TS orderByBalance); a balance with nothing
	// expiring reads the far-future sentinel so it ranks behind every
	// expiring one but ahead of unknowns.
	earliest := int64(0)
	for _, lot := range probe.Balance.Lots {
		if lot.ExpiresAt > 0 && (earliest == 0 || lot.ExpiresAt < earliest) {
			earliest = lot.ExpiresAt
		}
	}
	if earliest > 0 {
		return float64(earliest), true
	}
	// Nothing expiring: readable, ranks last among readables — ahead
	// of unknown, behind every expiring.
	return float64(permanentExpirySentinel), true
}

// expiryPinnedOf reports whether a candidate is the pinned account of its
// platform (TS orderByBalance pinned-first tier; platform_pin table).
func expiryPinnedOf(st *store.Store, c routing.Candidate) bool {
	tgt, ok := c.Payload.(pipeline.Target)
	if !ok {
		return false
	}
	account := tgt.AccountRef
	if account == "" {
		account = tgt.AccountID
	}
	platform := tgt.Group
	if platform == "" {
		platform = tgt.PlatformID
	}
	if st == nil || account == "" || platform == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pinned, found, err := st.GetPin(ctx, platform)
	if err != nil || !found {
		return false
	}
	return pinned == account
}

// permanentExpirySentinel ranks "nothing expires" balances
// behind every expiring one (TS orderByBalance: principal goes
// last). Far future, past any real lot expiry.
const permanentExpirySentinel = int64(4102444800000) // 2100-01-01T00:00:00Z ms

// usageStore adapts *store.Store to httpapi.UsageRecorder (the real
// accounting write face wired into Server.Usage; nil store → nil recorder
// so a minimal env-only gateway skips accounting rather than panic).
type usageStore struct{ st *store.Store }

func usageRecorderOf(st *store.Store) httpapi.UsageRecorder {
	if st == nil {
		return nil
	}
	return usageStore{st: st}
}

// responseSessionStoreOf avoids a typed-nil *store.Store sitting in the
// httpapi.ResponseSessionStore interface (same nil-store rule as usage).
func responseSessionStoreOf(st *store.Store) httpapi.ResponseSessionStore {
	if st == nil {
		return nil
	}
	return st
}

// externalSessionRecorderOf avoids a typed-nil *store.Store sitting in the
// httpapi.ExternalSessionRecorder interface (same nil-store rule as above).
func externalSessionRecorderOf(st *store.Store) httpapi.ExternalSessionRecorder {
	if st == nil {
		return nil
	}
	return st
}

func (u usageStore) RecordUsage(ctx context.Context, row store.UsageRow) error {
	return u.st.RecordUsage(ctx, row)
}

func (u usageStore) RecordAggregateUsage(ctx context.Context, e store.AggregateUsageEntry) error {
	return u.st.RecordAggregateUsage(ctx, e)
}

// pluginTableStates reads the plugin table state column into the map
// HostOptions.PluginStates carries (startup assembly step \u2462 input).
// A read failure degrades to all-off (the safe default), never all-on.
func pluginTableStates(ctx context.Context, st *store.Store) map[string]pluginrt.State {
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		return map[string]pluginrt.State{}
	}
	out := make(map[string]pluginrt.State, len(rows))
	for _, r := range rows {
		out[r.ID] = pluginrt.State(r.State)
	}
	return out
}

// pruneSeededPlatformsWithoutForward removes the platform row earlier
// versions planted for a plugin that no longer exports forward (a
// FORWARD plugin gets a seeded row from its manifest; once forward is
// removed the row is an orphan blank platform). Only the exact seeded
// shape is removed — blank base_url/kind, no accounts, plugin_ids empty
// or [pluginID] — so a user-created platform that happens to share the
// plugin id (opencode-go) is kept.
func pruneSeededPlatformsWithoutForward(ctx context.Context, st *store.Store, host *pluginrt.Host, log *slog.Logger) {
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		log.Warn("platform rows read failed", "error", err.Error())
		return
	}
	byID := make(map[string]store.PlatformRow, len(rows))
	for _, row := range rows {
		byID[row.RouteAddress] = row
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		log.Warn("providers read failed", "error", err.Error())
		return
	}
	accountCount := map[string]int{}
	for _, p := range providers {
		accountCount[p.Platform]++
	}
	for _, pl := range host.List() {
		id := pl.Manifest.ID
		if id == "" {
			continue
		}
		hasForward := false
		for _, c := range host.CapabilitiesOf(id) {
			if c == pluginrt.CapForward {
				hasForward = true
				break
			}
		}
		if hasForward {
			continue
		}
		row, ok := byID[id]
		if !ok {
			continue
		}
		if strings.TrimSpace(row.BaseURL) != "" || strings.TrimSpace(row.Kind) != "" {
			continue
		}
		if len(row.PluginIDs) > 0 {
			owned := false
			for _, pid := range row.PluginIDs {
				if pid == id {
					owned = true
					break
				}
			}
			if !owned {
				continue
			}
		}
		if accountCount[id] > 0 {
			continue
		}
		deleted, err := st.DeletePlatformRow(ctx, id)
		if err != nil {
			log.Warn("seeded platform prune failed", "platform", id, "error", err.Error())
			continue
		}
		if deleted {
			log.Info("pruned seeded platform row for non-forward plugin", "platform", id)
		}
	}
}

// registerScannedPlugins writes one plugin row per scanned plugin
// (step \u2460): new rows land state=off with the manifest JSON; existing
// rows refresh source/manifest only (UpsertPluginRow never touches the
// state column, so a user-enabled plugin survives restarts). Source is
// preserved for plugins loaded from a github checkout; stale local-dir
// rows whose directory is gone are pruned generically (no hardcoded
// plugin ids).
func registerScannedPlugins(ctx context.Context, st *store.Store, host *pluginrt.Host, dirs []string, dataDir string, log *slog.Logger) {
	now := time.Now()
	priorRows, err := st.ListPlugins(ctx)
	if err != nil {
		log.Warn("plugin rows read failed", "error", err.Error())
	}
	existing := make(map[string]store.PluginRow, len(priorRows))
	for _, r := range priorRows {
		existing[r.ID] = r
	}
	loaded := map[string]bool{}
	for _, pl := range host.List() {
		id := pl.Manifest.ID
		if id == "" {
			continue
		}
		loaded[id] = true
		manifestJSON, err := json.Marshal(pl.Manifest)
		if err != nil {
			log.Warn("plugin manifest marshal failed", "plugin", id, "error", err.Error())
			continue
		}
		source := pluginSourceOf(pl.Path)
		if ex, ok := existing[id]; ok && strings.HasPrefix(ex.Source, "github:") {
			if dir, ok := githubCheckoutDir(dataDir, ex.Source); ok && filepath.Clean(dir) == filepath.Clean(pl.Path) {
				source = ex.Source
			}
		}
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: id, Source: source, State: "off",
			Manifest: string(manifestJSON), UpdatedAt: now,
		}); err != nil {
			log.Warn("plugin registringy write failed", "plugin", id, "error", err.Error())
		}
	}
	for _, row := range priorRows {
		if loaded[row.ID] || !strings.HasPrefix(row.Source, "dir:") {
			continue
		}
		name := strings.TrimPrefix(row.Source, "dir:")
		if _, ok := resolveDirSource(name, dirs, dataDir); !ok {
			if err := st.DeletePluginRow(ctx, row.ID); err != nil {
				log.Warn("plugin stale row delete failed", "plugin", row.ID, "error", err.Error())
			}
		}
	}
}

// pluginSourceOf renders the plugin row source for a locally scanned plugin:
// dir:<directory name> for directory plugins (the local-scan shape).
func pluginSourceOf(path string) string {
	base := filepath.Base(path)
	if base == "" || base == "." {
		return "dir:"
	}
	return "dir:" + base
}

// resolveDirSource resolves a dir:<name> plugin source against the local
// plugin roots and the data dir's plugins directory.
func resolveDirSource(name string, roots []string, dataDir string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", false
	}
	var candidates []string
	if filepath.IsAbs(name) {
		candidates = append(candidates, name)
	} else {
		candidates = append(candidates, filepath.Join(dataDir, "plugins", name))
		for _, root := range roots {
			candidates = append(candidates, filepath.Join(root, name))
		}
		candidates = append(candidates, filepath.Join("plugins", name))
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && st.IsDir() {
			if abs, err := filepath.Abs(c); err == nil {
				return abs, true
			}
			return c, true
		}
	}
	return "", false
}

// githubCheckoutDir maps github:<owner>/<repo> to the local checkout path.
func githubCheckoutDir(dataDir, source string) (string, bool) {
	repo := strings.TrimPrefix(strings.TrimSpace(source), "github:")
	repo = strings.TrimSuffix(repo, ".git")
	parts := strings.Split(repo, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" || strings.Contains(repo, "..") {
		return "", false
	}
	return filepath.Join(dataDir, "plugins", "github", parts[0], parts[1]), true
}

// ensureGithubPluginCheckout clones/reuses the checkout for a github:<owner>/<repo>
// plugin source. FACADE_GIT_BASE_URL overrides https://github.com/ for tests
// and mirrors.
func ensureGithubPluginCheckout(ctx context.Context, dataDir, source string) (string, error) {
	dest, ok := githubCheckoutDir(dataDir, source)
	if !ok {
		return "", fmt.Errorf("invalid github plugin source %q", source)
	}
	if st, err := os.Stat(filepath.Join(dest, ".git")); err == nil && st.IsDir() {
		return dest, nil
	}
	if err := os.RemoveAll(dest); err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return "", err
	}
	base := strings.TrimSpace(os.Getenv("FACADE_GIT_BASE_URL"))
	if base == "" {
		base = "https://github.com/"
	}
	if !strings.HasSuffix(base, "/") {
		base += "/"
	}
	repo := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(source), "github:"), ".git")
	url := base + repo + ".git"
	cloneCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cloneCtx, "git", "clone", "--depth", "1", url, dest)
	out, err := cmd.CombinedOutput()
	if err != nil {
		_ = os.RemoveAll(dest)
		return "", fmt.Errorf("git clone %s: %w: %s", url, err, strings.TrimSpace(string(out)))
	}
	return dest, nil
}

// pluginSourcePaths resolves the plugin table's dir:/github: sources into
// paths the host can scan. This is the second loading face besides the local
// plugin roots: plugins installed from a git download come from their
// checkout, local-dir rows come from their directory. Duplicate paths already
// covered by a scan root are skipped.
func pluginSourcePaths(ctx context.Context, dataDir string, st *store.Store, log *slog.Logger) []string {
	if st == nil {
		return nil
	}
	rows, err := st.ListPlugins(ctx)
	if err != nil {
		log.Warn("plugin source rows read failed", "error", err.Error())
		return nil
	}
	roots := pluginsDirs(dataDir)
	var paths []string
	seen := map[string]bool{}
	add := func(p string) {
		p = filepath.Clean(p)
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		paths = append(paths, p)
	}
	for _, row := range rows {
		src := strings.TrimSpace(row.Source)
		switch {
		case strings.HasPrefix(src, "github:"):
			p, err := ensureGithubPluginCheckout(ctx, dataDir, src)
			if err != nil {
				log.Warn("github plugin checkout failed", "plugin", row.ID, "source", src, "error", err.Error())
				continue
			}
			add(p)
		case strings.HasPrefix(src, "dir:"):
			name := strings.TrimPrefix(src, "dir:")
			p, ok := resolveDirSource(name, roots, dataDir)
			if !ok {
				continue
			}
			// Skip if its parent is already scanned as a root.
			parent := filepath.Clean(filepath.Dir(p))
			covered := false
			for _, root := range roots {
				if absRoot, err := filepath.Abs(root); err == nil && parent == filepath.Clean(absRoot) {
					covered = true
					break
				}
			}
			if !covered {
				add(p)
			}
		}
	}
	return paths
}

// seedActivePluginPlatforms plants platform rows for every enabled plugin
// that declares a platform (step \u2463), using each plugin's manifest.
func seedActivePluginPlatforms(ctx context.Context, st *store.Store, host *pluginrt.Host, log *slog.Logger) {
	for _, pl := range host.List() {
		if pl.State != pluginrt.StateActive {
			continue
		}
		hasForward := false
		for _, c := range host.CapabilitiesOf(pl.Manifest.ID) {
			if c == pluginrt.CapForward {
				hasForward = true
				break
			}
		}
		if !hasForward {
			continue
		}
		if err := admin.SeedPluginPlatforms(ctx, st, pl.Manifest); err != nil {
			log.Warn("plugin seed failed", "plugin", pl.Manifest.ID, "error", err.Error())
		}
	}
}

// pluginConfigGet builds host.config.get for the plugin host: env > DB
// config table > unset (nil), matching TS readEnvValue/config resolve order
// (empty env counts as unset; a DB row wins over nothing). Keys are scoped
// to the plugin's own vendor section, mirroring each plugin manifest's
// configGroups declaration: a plugin never reads another vendor's settings.
// Values are returned JSON-encoded strings (hostapi rt.ParseJSON expects a
// JSON value) and resolved on each call, so env and DB changes are visible to
// the next request.
// webToolProviderStateLister adapts the store rows to the webaccess
// dispatch read face. The table is the only state source: env and config
// keys never override it.
type webToolProviderStateLister struct {
	st *store.Store
}

func (l webToolProviderStateLister) ListProviderStates(ctx context.Context) ([]webaccess.ProviderState, error) {
	rows, err := l.st.ListWebToolProviders(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]webaccess.ProviderState, 0, len(rows))
	for _, r := range rows {
		out = append(out, webaccess.ProviderState{
			ID:        r.ID,
			Enabled:   r.Enabled,
			Aggregate: r.Aggregate,
			SortOrder: r.SortOrder,
		})
	}
	return out, nil
}
func pluginConfigGet(st *store.Store, hostOf func() *pluginrt.Host) func(ctx context.Context, pluginID, key string) (json.RawMessage, error) {
	return func(ctx context.Context, pluginID, key string) (json.RawMessage, error) {
		if !pluginConfigKeyAllowed(hostOf(), pluginID, key) {
			return nil, nil
		}
		if v, ok := os.LookupEnv(key); ok && v != "" {
			b, err := json.Marshal(v)
			if err != nil {
				return nil, err
			}
			return json.RawMessage(b), nil
		}
		if st != nil {
			v, found, err := st.GetConfigValue(ctx, key)
			if err != nil {
				return nil, err
			}
			if found {
				b, err := json.Marshal(v)
				if err != nil {
					return nil, err
				}
				return json.RawMessage(b), nil
			}
		}
		return nil, nil
	}
}

func manifestOfHost(host *pluginrt.Host, pluginID string) pluginrt.Manifest {
	if host == nil {
		return pluginrt.Manifest{}
	}
	for _, p := range host.List() {
		if p.Manifest.ID == pluginID {
			return p.Manifest
		}
	}
	return pluginrt.Manifest{}
}

// pluginConfigKeyAllowed decides whether the host may resolve key for
// pluginID through the ConfigGet callback. This callback serves two
// callers with opposite needs: host.config.get (JS-visible, gated again
// inside pluginrt) and host-side auth injection, which must resolve the
// plugin's own declared secret fields while JS never may. The pluginrt
// gate blocks JS from secrets before this callback runs, so letting a
// plugin's own declared fields through here is what keeps injection
// working without handing the value to plugin code.
//
// The whitelist itself mirrors the pluginrt manifest rules:
//
//   - a plugin declaring configFields resolves only its declared fields
//     (injection needs the secret ones; undeclared keys never resolve).
//   - a webSearch plugin without configFields resolves only its
//     configGroups whitelist, and with neither declaration resolves
//     nothing — it must never fall into the legacy unrestricted branch.
//   - any other plugin with configGroups keeps that whitelist; a plugin
//     with neither declaration keeps the legacy unrestricted default,
//     which older plugins with no declarations at all rely on.
//
// Past the plugin's own whitelist, the host-wide secret registry still
// applies: a key another loaded plugin declares secret, or a built-in
// gateway provider key (webaccess.SecretConfigKeys), never resolves — even
// when a plugin declares the same key in its own configFields/auth, because
// host-side auth injection would otherwise let a plugin exfiltrate the
// gateway credential to its allowedHosts. Only a plugin's own distinct
// fields resolve for its own auth injection.
func pluginConfigKeyAllowed(host *pluginrt.Host, pluginID, key string) bool {
	if strings.TrimSpace(key) == "" {
		return false
	}
	manifest := manifestOfHost(host, pluginID)
	if len(manifest.ConfigFields) > 0 {
		declared := false
		for _, field := range manifest.ConfigFields {
			if field.Key == key {
				declared = true
				break
			}
		}
		if !declared {
			return false
		}
	} else if manifest.WebSearch != nil {
		if len(manifest.ConfigGroups) == 0 || !configGroupsAllow(manifest, key) {
			return false
		}
	} else if len(manifest.ConfigGroups) > 0 && !configGroupsAllow(manifest, key) {
		return false
	}
	// Global secret registry: other plugins' declared secrets and the
	// built-in gateway provider keys are never resolvable cross-plugin,
	// even for a legacy plugin whose own whitelist is unrestricted.
	if host != nil {
		for _, p := range host.List() {
			if p.Manifest.ID == pluginID {
				continue
			}
			for _, field := range p.Manifest.ConfigFields {
				if field.Secret && field.Key == key {
					return false
				}
			}
			for _, rule := range p.Manifest.Auth {
				if rule.Field == key {
					return false
				}
			}
		}
	}
	for _, secretKey := range webaccess.SecretConfigKeys() {
		if secretKey == key {
			return false
		}
	}
	return true
}

// configGroupsAllow applies one manifest's configGroups prefix/key
// whitelist. It is the main-package twin of the pluginrt gate: both
// layers enforce the same manifest declaration so neither a direct
// ConfigGet caller nor the JS surface can widen it.
func configGroupsAllow(manifest pluginrt.Manifest, key string) bool {
	for _, raw := range manifest.ConfigGroups {
		var rule struct {
			Prefix string `json:"prefix"`
			Key    string `json:"key"`
		}
		if json.Unmarshal(raw, &rule) != nil {
			continue
		}
		if rule.Prefix != "" && strings.HasPrefix(key, rule.Prefix) {
			return true
		}
		if rule.Key != "" && key == rule.Key {
			return true
		}
	}
	return false
}
