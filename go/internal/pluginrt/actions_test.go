package pluginrt

// actions_test.go — custom-actions registration rules: manifest.actions and
// the exported actions object must name the same members one-to-one, ids
// follow the single-segment shape, and CapActions follows the export.

import (
	"strings"
	"testing"
)

func TestPluginActionsDeclaredAndExportedLoads(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", actions: [
  { id: "claimStatus", label: "状态" },
  { id: "claim-manual_x", label: "领取" },
]};
export const actions = {
  async claimStatus() { return { ok: true }; },
  async "claim-manual_x"() { return { ok: true }; },
};
`
	h := scanInlineHost(t, src)
	list := h.List()
	if len(list) != 1 {
		t.Fatalf("scanned plugins = %d, want 1", len(list))
	}
	if list[0].State != StateActive {
		t.Fatalf("state = %s, want active (err=%v)", list[0].State, list[0].Err)
	}
	var hasActions bool
	for _, c := range h.CapabilitiesOf("probe") {
		if c == CapActions {
			hasActions = true
		}
	}
	if !hasActions {
		t.Fatalf("caps = %v, want actions", h.CapabilitiesOf("probe"))
	}
	got := h.ActionsOf("probe")
	if len(got) != 2 || got[0].ID != "claimStatus" || got[1].ID != "claim-manual_x" {
		t.Fatalf("ActionsOf = %+v, want declared pair", got)
	}
}

func TestPluginActionsDeclarationWithoutExportFails(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "ping" }] };
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), "requires the actions export") {
		t.Fatalf("err = %v, want actions export requirement", p.Err)
	}
}

func TestPluginActionsExportWithoutDeclarationFails(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1" };
export const actions = { async ping() { return {}; } };
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), "requires manifest.actions") {
		t.Fatalf("err = %v, want manifest.actions requirement", p.Err)
	}
}

func TestPluginActionsUndeclaredMemberFails(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "ping" }] };
export const actions = {
  async ping() { return {}; },
  async pong() { return {}; },
};
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `"actions.pong" is not declared`) {
		t.Fatalf("err = %v, want undeclared member refusal", p.Err)
	}
}

func TestPluginActionsMissingMemberFails(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "ping" }, { id: "pong" }] };
export const actions = { async ping() { return {}; } };
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `"pong" has no actions export member`) {
		t.Fatalf("err = %v, want missing member refusal", p.Err)
	}
}

func TestPluginActionsInvalidAndDuplicateIDsFail(t *testing.T) {
	cases := []struct {
		name string
		id   string
		want string
	}{
		{"dot", "a.b", "is invalid"},
		{"leading digit", "1abc", "is invalid"},
		{"empty", "", "is invalid"},
		{"too long", strings.Repeat("a", 65), "is invalid"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "` + tc.id + `" }] };
export const actions = { async ping() { return {}; } };
`
			p := scanInlinePlugin(t, src)
			if p.State != StateFailed {
				t.Fatalf("state = %s, want failed for id %q", p.State, tc.id)
			}
			if p.Err == nil || !strings.Contains(p.Err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", p.Err, tc.want)
			}
		})
	}
	t.Run("duplicate", func(t *testing.T) {
		src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "ping" }, { id: "ping" }] };
export const actions = { async ping() { return {}; } };
`
		p := scanInlinePlugin(t, src)
		if p.State != StateFailed {
			t.Fatalf("state = %s, want failed", p.State)
		}
		if p.Err == nil || !strings.Contains(p.Err.Error(), "duplicate id") {
			t.Fatalf("err = %v, want duplicate refusal", p.Err)
		}
	})
}

func TestPluginActionsNonFunctionMemberFails(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1", actions: [{ id: "ping" }] };
export const actions = { ping: 42 };
`
	p := scanInlinePlugin(t, src)
	if p.State != StateFailed {
		t.Fatalf("state = %s, want failed", p.State)
	}
	if p.Err == nil || !strings.Contains(p.Err.Error(), `"actions.ping" must be a function`) {
		t.Fatalf("err = %v, want member function refusal", p.Err)
	}
}

func TestPluginActionsNoActionsPluginUnaffected(t *testing.T) {
	src := `
export const manifest = { id: "probe", api: "^1" };
export async function forward() { return {}; }
`
	h := scanInlineHost(t, src)
	list := h.List()
	if len(list) != 1 || list[0].State != StateActive {
		t.Fatalf("state = %+v, want active", list)
	}
	for _, c := range h.CapabilitiesOf("probe") {
		if c == CapActions {
			t.Fatal("plugin without actions export must not advertise actions")
		}
	}
	if got := h.ActionsOf("probe"); len(got) != 0 {
		t.Fatalf("ActionsOf = %v, want empty", got)
	}
}
