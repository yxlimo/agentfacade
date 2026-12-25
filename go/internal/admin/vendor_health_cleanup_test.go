package admin

import (
	"testing"

	"agentfacade/internal/pluginrt"
)

// vendor_health_cleanup_test.go — vendor health → quotaProbe 行只保留结构化
// 状态/数字，不再回退到固定的中文额度句子（missing/ok 的 Message 留空；
// 上游/插件给的真实 message 原样保留）。

func TestVendorHealthProbeHasNoCannedMessage(t *testing.T) {
	cases := []struct {
		name      string
		shape     string
		health    map[string]any
		wantState string
		wantMsg   string
		wantAvail float64
	}{
		{
			name: "minimax-missing", shape: healthShapeMinimax,
			health: map[string]any{
				"balanceProbe":   map[string]any{"state": "missing"},
				"tokenPlanProbe": map[string]any{"state": "missing"},
			},
			wantState: "missing",
		},
		{
			name: "minimax-ok", shape: healthShapeMinimax,
			health: map[string]any{
				"balanceProbe":          map[string]any{"state": "ok"},
				"tokenPlanProbe":        map[string]any{"state": "ok"},
				"balance":               map[string]any{"available": 12.5},
				"credits":               []any{},
				"creditFallbackEnabled": map[string]any{"enabled": false},
			},
			wantState: "ok", wantAvail: 12.5,
		},
		{
			name: "qoder-missing", shape: healthShapeQoder,
			health:    map[string]any{"quota": map[string]any{"state": "missing"}},
			wantState: "missing",
		},
		{
			name: "qoder-ok", shape: healthShapeQoder,
			health: map[string]any{
				"quota": map[string]any{"state": "ok"},
				"credits": map[string]any{
					"plan":  map[string]any{"remaining": 5.0, "total": 10.0, "used": 5.0},
					"addOn": map[string]any{"remaining": 2.0, "total": 2.0, "used": 0.0},
				},
			},
			wantState: "ok", wantAvail: 7,
		},
		{
			name: "qoder-failed-keeps-plugin-message", shape: healthShapeQoder,
			health:    map[string]any{"quota": map[string]any{"state": "failed", "message": "upstream boom"}},
			wantState: "unknown", wantMsg: "upstream boom",
		},
		{
			name: "workbuddy-missing", shape: healthShapeWorkbuddy,
			health:    map[string]any{"resources": map[string]any{"state": "missing"}},
			wantState: "missing",
		},
		{
			name: "workbuddy-ok", shape: healthShapeWorkbuddy,
			health: map[string]any{"resources": map[string]any{
				"state": "ok",
				"value": map[string]any{
					"total": 10.0,
					"lots": []any{map[string]any{
						"id": "l1", "name": "L", "remaining": 10.0, "expiresAt": 123.0, "active": true,
					}},
					"groups": []any{},
				},
			}},
			wantState: "ok", wantAvail: 10,
		},
		{
			name: "zcode-missing", shape: healthShapeZcode,
			health:    map[string]any{"quota": map[string]any{"state": "missing"}},
			wantState: "missing",
		},
		{
			name: "zcode-ok", shape: healthShapeZcode,
			health: map[string]any{"quota": map[string]any{
				"state": "ok",
				"value": map[string]any{"buckets": []any{map[string]any{
					"showName": "B", "remaining": 42.0, "total": 100.0, "used": 58.0, "expiresAt": 1234567890000.0,
				}}},
			}},
			wantState: "ok", wantAvail: 42,
		},
		{
			name: "zcode-failed-keeps-plugin-message", shape: healthShapeZcode,
			health:    map[string]any{"quota": map[string]any{"state": "failed", "message": "upstream err"}},
			wantState: "unknown", wantMsg: "upstream err",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			row := quotaProbeFromHealth(c.shape, c.health, "")
			if row.State != c.wantState {
				t.Fatalf("state = %q，想要 %q", row.State, c.wantState)
			}
			if row.Message != c.wantMsg {
				t.Fatalf("message = %q，想要 %q（不得回退固定中文句子）", row.Message, c.wantMsg)
			}
			if c.wantAvail != 0 {
				if row.Balance == nil || row.Balance.Available != c.wantAvail {
					t.Fatalf("balance.available = %+v，想要 %v", row.Balance, c.wantAvail)
				}
			}
		})
	}
}

func TestHealthShapeComesFromManifestNotKindName(t *testing.T) {
	lister := stubLister{plugins: []pluginrt.Plugin{
		{Manifest: pluginrt.Manifest{
			ID: "qoder", HealthShape: "qoder",
			Platforms: []pluginrt.PlatformEntry{{Kind: "qoder"}},
		}},
		{Manifest: pluginrt.Manifest{
			ID: "qoder-cn", HealthShape: "qoder",
			Platforms: []pluginrt.PlatformEntry{{Kind: "qoder-cn"}},
		}},
		{Manifest: pluginrt.Manifest{
			ID: "acme", HealthShape: "workbuddy",
			Platforms: []pluginrt.PlatformEntry{{Kind: "acme-chat"}},
		}},
		{Manifest: pluginrt.Manifest{
			ID: "plain", Platforms: []pluginrt.PlatformEntry{{Kind: "plain-kind"}},
		}},
	}}
	for kind, want := range map[string]string{
		"qoder":      "qoder",
		"qoder-cn":   "qoder",
		"acme-chat":  "workbuddy",
		"plain-kind": "",
		"unknown":    "",
	} {
		if got := healthShapeOfKind(lister, kind); got != want {
			t.Fatalf("healthShapeOfKind(%q) = %q, want %q", kind, got, want)
		}
	}
}
