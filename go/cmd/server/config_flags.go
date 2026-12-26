package main

import (
	"context"
	"log/slog"
	"os"
	"strings"

	"agentfacade/internal/store"
)

func parseBoolSetting(raw string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true, true
	case "0", "false", "no", "off":
		return false, true
	}
	return false, false
}

func configBoolOf(st *store.Store, key string) bool {
	if raw := strings.TrimSpace(os.Getenv(key)); raw != "" {
		v, _ := parseBoolSetting(raw)
		return v
	}
	if st == nil {
		return false
	}
	rows, err := st.ListConfigRows(context.Background())
	if err != nil {
		slog.Warn("config flag: read config rows failed; answering false", "key", key, "err", err)
		return false
	}
	for _, r := range rows {
		if r.Key == key {
			v, _ := parseBoolSetting(r.Value)
			return v
		}
	}
	return false
}

func requireAPIKeyOf(st *store.Store) bool {
	return configBoolOf(st, "REQUIRE_API_KEY")
}

func responsesHistoryCacheEnabledOf(st *store.Store) bool {
	return configBoolOf(st, "RESPONSES_HISTORY_CACHE_ENABLED")
}
