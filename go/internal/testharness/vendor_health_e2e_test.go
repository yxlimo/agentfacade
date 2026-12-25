package testharness_test

// vendor_health_e2e_test.go — real-binary /health health-snapshot pipeline e2e
// using a synthetic plugin (temp dir, arbitrary id) whose manifest kind is a
// vendor health kind and which exports the health hook: the host must call
// the plugin's health hook (host.config.get + host.http.fetch), land the
// returned row in /health upstreams[platform].accounts[].snapshot, derive the
// quota:<accountId> cache row, and scrub secret-bearing keys.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/go-cmp/cmp"

	"agentfacade/internal/fakeupstream"
	"agentfacade/internal/store"
)

const vendorHealthSynthSecret = "sk-synth-health-not-real-0123456789" // privacy:allow — 编造的样例

const vendorHealthSynthPluginJS = `export const manifest = { id: "synthhealth", api: "^1", healthShape: "zcode", platforms: [{ kind: "zcode", label: "Synth Health", login: "session" }] };
export async function health(accountRef) {
  const base = await host.config.get("SYNTH_HEALTH_BASE");
  if (!base) throw new Error("missing SYNTH_HEALTH_BASE");
  const res = await host.http.fetch(base + "/healthz");
  if (res.status !== 200) throw new Error("healthz status " + res.status);
  return JSON.parse(res.body);
}
`

func TestE2EHealthSnapshotFromSyntheticHealthHook(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	up := fakeupstream.StartWithHandler(t, func(req fakeupstream.CapturedRequest) *fakeupstream.Response {
		if req.Path != "/healthz" {
			return &fakeupstream.Response{Status: 404, Body: `{"error":"unexpected path"}`}
		}
		// The health hook returns this object verbatim; the "token" key must
		// be scrubbed before the row reaches the /health wire.
		return &fakeupstream.Response{
			Status:  200,
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    fmt.Sprintf(`{"quota":{"state":"ok","message":"synth health ok"},"token":%q,"note":"synth"}`, vendorHealthSynthSecret),
		}
	})

	root := t.TempDir()
	writeSynthPlugin(t, root, "synthhealth", vendorHealthSynthPluginJS)
	dataDir := t.TempDir()
	session := fmt.Sprintf(
		`{"token":%q,"expiresAtMs":%d,"userId":"u-synth"}`,
		vendorHealthSynthSecret, nowMs+48*3600_000)
	e2eSeedPlatforms(t, dataDir, []e2ePlatform{
		{id: "synthz", label: "Synth Health", kind: "zcode", baseURL: up.URL(), models: `{"items":["m"]}`},
	}, func(ctx context.Context, st *store.Store) {
		pluginCfgSeedActivePlugin(t, ctx, st, "synthhealth", "zcode")
		pluginCfgSeedSession(t, ctx, st, "synthz-acct", session)
	})
	gw := e2eGateway(t, dataDir, map[string]string{
		"FACADE_PLUGINS_DIR": root,
		"PERIODIC_ENABLED":   "true",
		"BENEFITS_DISABLED":  "true",
		"SYNTH_HEALTH_BASE":  up.URL(),
	})
	defer gw.Stop()

	// Poll /health until the synthetic health snapshot row appears.
	deadline := time.Now().Add(20 * time.Second)
	var lastBody []byte
	var snap map[string]any
	for {
		status, _, body := doJSON(t, http.MethodGet, gw.Base+"/health", nil, nil)
		lastBody = body
		if status == http.StatusOK {
			m := decodeObj(t, body)
			ups, _ := m["upstreams"].(map[string]any)
			plat, _ := ups["synthz"].(map[string]any)
			accts, _ := plat["accounts"].([]any)
			for _, raw := range accts {
				acct, _ := raw.(map[string]any)
				if acct == nil || acct["id"] != "synthz-acct" {
					continue
				}
				if s, ok := acct["snapshot"].(map[string]any); ok && s != nil {
					snap = s
				}
			}
		}
		if snap != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("health snapshot not present in /health after 20s; last body: %s\n--- child log ---\n%s", lastBody, gw.Log())
		}
		time.Sleep(150 * time.Millisecond)
	}

	quota, _ := snap["quota"].(map[string]any)
	if diff := cmp.Diff("ok", quota["state"]); diff != "" {
		t.Errorf("snapshot quota.state mismatch (-want +got):\n%s", diff)
	}
	if diff := cmp.Diff("synth", snap["note"]); diff != "" {
		t.Errorf("snapshot note mismatch (-want +got):\n%s", diff)
	}
	if _, leaked := snap["token"]; leaked {
		t.Errorf("snapshot kept secret-bearing key token: %v", snap)
	}
	if strings.Contains(string(lastBody), vendorHealthSynthSecret) {
		t.Errorf("/health body leaked session credential")
	}

	// The health hook hit the configured fake upstream through host.http.fetch.
	gotPaths := map[string]int{}
	for _, req := range up.Requests() {
		gotPaths[req.Path]++
	}
	if gotPaths["/healthz"] == 0 {
		t.Errorf("fake upstream paths = %v, want /healthz hit by the health hook", gotPaths)
	}

	// Derived quota:<accountId> cache row (written after the snapshot commit).
	deadline = time.Now().Add(5 * time.Second)
	for {
		var found bool
		var state string
		usagePinRead(t, dataDir, func(ctx context.Context, st *store.Store) {
			row, ok, err := st.GetCache(ctx, "quota:synthz-acct")
			if err != nil {
				t.Fatalf("read quota cache: %v", err)
			}
			if !ok {
				return
			}
			found = true
			var parsed map[string]any
			if err := json.Unmarshal([]byte(row.Data), &parsed); err != nil {
				t.Fatalf("parse quota cache: %v", err)
			}
			state, _ = parsed["state"].(string)
		})
		if found {
			if state != "ok" {
				t.Errorf("cache quota:synthz-acct state = %q, want ok", state)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Errorf("cache quota:synthz-acct not written after 5s\n--- child log ---\n%s", gw.Log())
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
}
