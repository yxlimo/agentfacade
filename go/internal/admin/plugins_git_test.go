package admin

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// Offline git plugin fixtures: a throwaway work repository is cloned --bare
// under a repos root and served to the code under test through
// FACADE_GIT_BASE_URL=file://…, so no test ever touches the network

const gitFixtureOwner = "testowner"
const gitFixtureRepo = "testrepo"

func gitFixturePluginJS(id, label string) string {
	return "export const manifest = {\n" +
		"  id: \"" + id + "\",\n" +
		"  api: \"^1\",\n" +
		"  version: \"1.0.0\",\n" +
		"  kind: \"\",\n" +
		"  label: \"" + label + "\",\n" +
		"  login: \"api_key\",\n" +
		"  inferWith: \"api_key\",\n" +
		"};\n" +
		"export async function handle(ctx, call) { return new Response(JSON.stringify({ text: \"" + label + "\" }), { status: 200 }); }\n" +
		"export async function credential() { return null; }\n"
}

func gitFixtureGit(t *testing.T, dir string, envExtra []string, args ...string) string {
	t.Helper()
	full := []string{}
	if dir != "" {
		full = append(full, "-C", dir)
	}
	full = append(full, args...)
	cmd := exec.Command("git", full...)
	env := []string{}
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "GIT_") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.invalid",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.invalid",
	)
	env = append(env, envExtra...)
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

type gitPluginFixture struct {
	base      string
	work      string
	reposRoot string
	bare      string
	branch    string
}

func newGitPluginFixture(t *testing.T) *gitPluginFixture {
	t.Helper()
	base := t.TempDir()
	work := filepath.Join(base, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	gitFixtureGit(t, work, nil, "init")
	branch := gitFixtureGit(t, work, nil, "branch", "--show-current")
	reposRoot := filepath.Join(base, "repos")
	bare := filepath.Join(reposRoot, gitFixtureOwner, gitFixtureRepo+".git")
	t.Setenv("FACADE_GIT_BASE_URL", "file://"+filepath.ToSlash(reposRoot)+"/")
	return &gitPluginFixture{base: base, work: work, reposRoot: reposRoot, bare: bare, branch: branch}
}

func (f *gitPluginFixture) writePlugin(t *testing.T, relDir, id, label string) {
	t.Helper()
	dir := f.work
	if relDir != "" {
		dir = filepath.Join(f.work, filepath.FromSlash(relDir))
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(gitFixturePluginJS(id, label)), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *gitPluginFixture) commitAll(t *testing.T, msg, committerDate string) string {
	t.Helper()
	gitFixtureGit(t, f.work, nil, "add", "-A")
	var env []string
	if committerDate != "" {
		env = []string{"GIT_AUTHOR_DATE=" + committerDate, "GIT_COMMITTER_DATE=" + committerDate}
	}
	gitFixtureGit(t, f.work, env, "commit", "-m", msg)
	return gitFixtureGit(t, f.work, nil, "rev-parse", "HEAD")
}

func (f *gitPluginFixture) tag(t *testing.T, name string) {
	t.Helper()
	gitFixtureGit(t, f.work, nil, "tag", name)
}

func (f *gitPluginFixture) publish(t *testing.T) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(f.bare), 0o755); err != nil {
		t.Fatal(err)
	}
	gitFixtureGit(t, f.base, nil, "clone", "--bare", f.work, f.bare)
}

func (f *gitPluginFixture) push(t *testing.T) {
	t.Helper()
	gitFixtureGit(t, f.work, nil, "push", f.bare, "HEAD:refs/heads/"+f.branch)
	// Tags are not pushed by the branch refspec above; push them explicitly
	// so ls-remote sees the same tag set the work repo has
	if tags := gitFixtureGit(t, f.work, nil, "tag", "-l"); tags != "" {
		gitFixtureGit(t, f.work, nil, "push", f.bare, "refs/tags/*")
	}
}

func newGitPluginTestService(t *testing.T, host PluginLister) (*service, *store.Store, string) {
	t.Helper()
	dataDir := t.TempDir()
	t.Setenv("FACADE_DATA_DIR", dataDir)
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(context.Background()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: host}}
	return svc, st, dataDir
}

func newGitPluginEmptyHost(t *testing.T) *pluginrt.Host {
	t.Helper()
	host := pluginrt.NewHost([]string{t.TempDir()}, pluginrt.HostOptions{
		PluginStates: map[string]pluginrt.State{},
	})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan empty host: %v", err)
	}
	return host
}

func gitInstallRPC(t *testing.T, svc *service, url string) *adminv1.InstallPluginFromGitResponse {
	t.Helper()
	resp, err := svc.InstallPluginFromGit(context.Background(), connect.NewRequest(&adminv1.InstallPluginFromGitRequest{Url: url}))
	if err != nil {
		t.Fatalf("InstallPluginFromGit(%q): %v", url, err)
	}
	return resp.Msg
}

func gitUpdateRPC(t *testing.T, svc *service, pluginID string) *adminv1.UpdatePluginFromGitResponse {
	t.Helper()
	resp, err := svc.UpdatePluginFromGit(context.Background(), connect.NewRequest(&adminv1.UpdatePluginFromGitRequest{PluginId: pluginID}))
	if err != nil {
		t.Fatalf("UpdatePluginFromGit(%q): %v", pluginID, err)
	}
	return resp.Msg
}

func gitHostLabel(t *testing.T, host *pluginrt.Host, id string) string {
	t.Helper()
	for _, p := range host.List() {
		if p.Manifest.ID == id {
			return p.Manifest.DisplayLabel()
		}
	}
	t.Fatalf("host has no plugin %s", id)
	return ""
}

func gitRowManifestLabel(t *testing.T, row store.PluginRow) string {
	t.Helper()
	var m struct {
		Label string `json:"label"`
	}
	if err := json.Unmarshal([]byte(row.Manifest), &m); err != nil {
		t.Fatalf("row manifest unmarshal: %v", err)
	}
	return m.Label
}

func TestParsePluginGitSourceForms(t *testing.T) {
	ok := []struct {
		in        string
		canonical string
		subpath   string
		ref       string
		explicit  bool
	}{
		{in: "https://github.com/testowner/testrepo", canonical: "github/testowner/testrepo"},
		{in: "https://github.com/testowner/testrepo.git", canonical: "github/testowner/testrepo"},
		{in: "https://github.com/testowner/testrepo/tree/main/packages/git-x", canonical: "github/testowner/testrepo/packages/git-x@main", subpath: "packages/git-x", ref: "main", explicit: true},
		{in: "https://github.com/testowner/testrepo/tree/v1.2.0", canonical: "github/testowner/testrepo@v1.2.0", ref: "v1.2.0", explicit: true},
		{in: "github/testowner/testrepo", canonical: "github/testowner/testrepo"},
		{in: "github/testowner/testrepo/packages/git-x", canonical: "github/testowner/testrepo/packages/git-x", subpath: "packages/git-x"},
		{in: "github/testowner/testrepo/packages/git-x@v1.0.0", canonical: "github/testowner/testrepo/packages/git-x@v1.0.0", subpath: "packages/git-x", ref: "v1.0.0", explicit: true},
		{in: "github:testowner/testrepo", canonical: "github/testowner/testrepo"},
		{in: "github.com/testowner/testrepo", canonical: "github/testowner/testrepo"},
	}
	for _, tc := range ok {
		src, err := ParsePluginGitSource(tc.in)
		if err != nil {
			t.Fatalf("ParsePluginGitSource(%q): %v", tc.in, err)
		}
		if src.Canonical() != tc.canonical || src.Subpath != tc.subpath || src.Ref != tc.ref || src.RefExplicit != tc.explicit {
			t.Fatalf("ParsePluginGitSource(%q) = %+v canonical %q, want canonical %q subpath %q ref %q explicit %v",
				tc.in, src, src.Canonical(), tc.canonical, tc.subpath, tc.ref, tc.explicit)
		}
	}
	bad := []string{
		"",
		"github/testowner/testrepo/../escape",
		"github/testowner/testrepo/packages/../../escape",
		"/github/testowner/testrepo",
		"github//testrepo",
		"github/testowner/",
		`github/testowner/testrepo\packages\git-x`,
		"github/testowner/testrepo@-leading-dash", // privacy:allow — synthetic rejection fixture
		"github/testowner/testrepo@bad..ref",      // privacy:allow — synthetic rejection fixture
		"github/testowner/testrepo@",
		"https://example.com/testowner/testrepo",          // privacy:allow — synthetic rejection fixture
		"https://user:pass@github.com/testowner/testrepo", // privacy:allow — synthetic rejection fixture
		"dir:some-local-plugin",
		"ssh://git@github.com/testowner/testrepo.git", // privacy:allow — synthetic rejection fixture
	}
	for _, in := range bad {
		if src, err := ParsePluginGitSource(in); err == nil {
			t.Fatalf("ParsePluginGitSource(%q) = %+v, want rejection", in, src)
		}
	}
}

func TestHighestSemverTagSelection(t *testing.T) {
	tag, ok := highestSemverTag([]string{"v1.2.0", "v1.10.0", "v1.9.9", "v2.0.0-alpha.1", "release-9", "1.3.0"})
	if !ok || tag != "v2.0.0-alpha.1" {
		t.Fatalf("highest = %q ok=%v, want v2.0.0-alpha.1", tag, ok)
	}
	tag, ok = highestSemverTag([]string{"v2.0.0-alpha.1", "v2.0.0", "v1.99.99"})
	if !ok || tag != "v2.0.0" {
		t.Fatalf("release over prerelease: highest = %q ok=%v, want v2.0.0", tag, ok)
	}
	if _, ok := highestSemverTag([]string{"release-a", "latest"}); ok {
		t.Fatal("non-version tags must not parse as semver")
	}
}

func TestInstallPluginFromGitSubpath(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "packages/git-sub", "git-sub", "Sub V1")
	fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, dataDir := newGitPluginTestService(t, host)

	resp := gitInstallRPC(t, svc, "github/testowner/testrepo/packages/git-sub")
	if !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	p := resp.GetPlugin()
	if p == nil || p.GetId() != "git-sub" {
		t.Fatalf("install plugin = %+v, want git-sub", p)
	}
	if p.GetSource() != "github/testowner/testrepo/packages/git-sub" {
		t.Fatalf("plugin source = %q, want canonical subpath source", p.GetSource())
	}
	if p.GetState() != adminv1.PluginState_PLUGIN_STATE_OFF {
		t.Fatalf("new plugin state = %v, want OFF", p.GetState())
	}
	row, found, err := st.GetPluginRow(context.Background(), "git-sub")
	if err != nil || !found {
		t.Fatalf("git-sub row missing: found=%v err=%v", found, err)
	}
	if row.Source != "github/testowner/testrepo/packages/git-sub" || row.State != "off" {
		t.Fatalf("row = %+v, want canonical source and off state", row)
	}
	checkoutFile := filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo", "packages", "git-sub", "index.js")
	if _, err := os.Stat(checkoutFile); err != nil {
		t.Fatalf("subpath checkout missing: %v", err)
	}
	if st2, known := host.PluginStateOf("git-sub"); !known || st2 != pluginrt.StateOff {
		t.Fatalf("host state for git-sub = %q known=%v, want off", st2, known)
	}
	if got := gitHostLabel(t, host, "git-sub"); got != "Sub V1" {
		t.Fatalf("host label = %q, want Sub V1 (tagless repo falls back to HEAD)", got)
	}
	// ListPlugins must surface the source for the panel's update affordance
	listed := pluginByID(listPlugins(t, svc), "git-sub")
	if listed == nil || listed.GetSource() != row.Source {
		t.Fatalf("ListPlugins source = %+v, want row source %q", listed, row.Source)
	}
}

func TestInstallPluginFromGitRepeatedRejected(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-once", "Once V1")
	fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, _ := newGitPluginTestService(t, host)

	first := gitInstallRPC(t, svc, "github/testowner/testrepo")
	if !first.GetOk() {
		t.Fatalf("first install failed: %q", first.GetMessage())
	}
	second := gitInstallRPC(t, svc, "https://github.com/testowner/testrepo")
	if second.GetOk() {
		t.Fatal("repeated install must answer ok=false")
	}
	if !strings.Contains(second.GetMessage(), "already installed") {
		t.Fatalf("repeated install message = %q, want already installed", second.GetMessage())
	}
	rows, err := st.ListPlugins(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	// The duplicate must not have written a second row or swapped state
	count := 0
	for _, r := range rows {
		if r.ID == "git-once" {
			count++
			if r.State != "off" {
				t.Fatalf("git-once state = %q after duplicate attempt, want off", r.State)
			}
		}
	}
	if count != 1 {
		t.Fatalf("git-once rows = %d, want exactly 1", count)
	}
}

func TestInstallPluginFromGitPrefersHighestSemverTag(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-tagged", "Tag One")
	fx.commitAll(t, "c1", "2024-01-01T00:00:00Z")
	fx.tag(t, "v1.0.0")
	fx.writePlugin(t, "", "git-tagged", "Tag Two")
	fx.commitAll(t, "c2", "2024-02-01T00:00:00Z")
	fx.tag(t, "v1.10.0")
	fx.writePlugin(t, "", "git-tagged", "Head Three")
	fx.commitAll(t, "c3", "2024-03-01T00:00:00Z")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, _, _ := newGitPluginTestService(t, host)
	resp := gitInstallRPC(t, svc, "github/testowner/testrepo")
	if !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	// v1.10.0 beats v1.0.0 numerically and beats the untagged HEAD commit
	if got := gitHostLabel(t, host, "git-tagged"); got != "Tag Two" {
		t.Fatalf("host label = %q, want Tag Two from highest semver tag v1.10.0", got)
	}
}

func TestInstallPluginFromGitNewestNonSemverTag(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-released", "Release Old")
	fx.commitAll(t, "c1", "2024-01-01T00:00:00Z")
	fx.tag(t, "release-old")
	fx.writePlugin(t, "", "git-released", "Release New")
	fx.commitAll(t, "c2", "2024-06-01T00:00:00Z")
	fx.tag(t, "release-new")
	fx.writePlugin(t, "", "git-released", "Head Newest")
	fx.commitAll(t, "c3", "2025-01-01T00:00:00Z")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, _, _ := newGitPluginTestService(t, host)
	resp := gitInstallRPC(t, svc, "github/testowner/testrepo")
	if !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	if got := gitHostLabel(t, host, "git-released"); got != "Release New" {
		t.Fatalf("host label = %q, want Release New from newest non-semver tag", got)
	}
}

func TestInstallPluginFromGitTreeURLAndExplicitRef(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "packages/git-tree", "git-tree", "Tree Head")
	fx.commitAll(t, "c1", "2024-01-01T00:00:00Z")
	fx.tag(t, "rel-1")
	fx.writePlugin(t, "packages/git-tree", "git-tree", "Tree Moved")
	fx.commitAll(t, "c2", "2024-02-01T00:00:00Z")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, _ := newGitPluginTestService(t, host)
	resp := gitInstallRPC(t, svc, "https://github.com/testowner/testrepo/tree/rel-1/packages/git-tree")
	if !resp.GetOk() {
		t.Fatalf("tree install failed: %q", resp.GetMessage())
	}
	row, found, err := st.GetPluginRow(context.Background(), "git-tree")
	if err != nil || !found {
		t.Fatalf("git-tree row missing: found=%v err=%v", found, err)
	}
	if row.Source != "github/testowner/testrepo/packages/git-tree@rel-1" {
		t.Fatalf("row source = %q, want canonical tree source with @rel-1", row.Source)
	}
	if got := gitHostLabel(t, host, "git-tree"); got != "Tree Head" {
		t.Fatalf("host label = %q, want Tree Head pinned at rel-1", got)
	}
}

func TestUpdatePluginFromGitActiveReloads(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-active", "Active V1")
	fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, dataDir := newGitPluginTestService(t, host)
	if resp := gitInstallRPC(t, svc, "github/testowner/testrepo"); !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	if _, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: "git-active", State: adminv1.PluginState_PLUGIN_STATE_ACTIVE,
	})); err != nil {
		t.Fatalf("activate: %v", err)
	}

	fx.writePlugin(t, "", "git-active", "Active V2")
	v2 := fx.commitAll(t, "v2", "")
	fx.push(t)

	resp := gitUpdateRPC(t, svc, "git-active")
	if !resp.GetOk() {
		t.Fatalf("update failed: %q", resp.GetMessage())
	}
	if !resp.GetChanged() {
		t.Fatal("update must report changed=true when HEAD moved")
	}
	if resp.GetRevision() != v2 {
		t.Fatalf("revision = %q, want new HEAD %q", resp.GetRevision(), v2)
	}
	if got := gitHostLabel(t, host, "git-active"); got != "Active V2" {
		t.Fatalf("host label after update = %q, want Active V2 from the reload", got)
	}
	row, found, err := st.GetPluginRow(context.Background(), "git-active")
	if err != nil || !found {
		t.Fatalf("row missing after update: found=%v err=%v", found, err)
	}
	if row.State != "active" {
		t.Fatalf("row state = %q after update, want preserved active", row.State)
	}
	if got := gitRowManifestLabel(t, row); got != "Active V2" {
		t.Fatalf("row manifest label = %q, want Active V2", got)
	}
	disk, err := os.ReadFile(filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo", "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "Active V2") {
		t.Fatalf("checkout index.js does not carry V2: %s", disk)
	}

	// A second update at the same revision reports no change and no reload
	again, err := svc.AgentUpdatePluginFromGit(context.Background(), "git-active")
	if err != nil {
		t.Fatalf("AgentUpdatePluginFromGit: %v", err)
	}
	if again.Changed || again.Reloaded {
		t.Fatalf("no-op update = %+v, want Changed=false Reloaded=false", again)
	}
	if again.PreviousRevision != v2 || again.Revision != v2 {
		t.Fatalf("no-op revisions prev=%q rev=%q, want both %q", again.PreviousRevision, again.Revision, v2)
	}
	if again.Source != "github/testowner/testrepo" {
		t.Fatalf("agent source = %q, want canonical", again.Source)
	}
}

func TestUpdatePluginFromGitOffDoesNotReload(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-off", "Off V1")
	fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, dataDir := newGitPluginTestService(t, host)
	if resp := gitInstallRPC(t, svc, "github/testowner/testrepo"); !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}

	fx.writePlugin(t, "", "git-off", "Off V2")
	v2 := fx.commitAll(t, "v2", "")
	fx.push(t)

	res, err := svc.AgentUpdatePluginFromGit(context.Background(), "git-off")
	if err != nil {
		t.Fatalf("AgentUpdatePluginFromGit: %v", err)
	}
	if !res.Changed || res.Reloaded {
		t.Fatalf("off update = %+v, want Changed=true Reloaded=false", res)
	}
	if res.Revision != v2 {
		t.Fatalf("revision = %q, want %q", res.Revision, v2)
	}
	// The host registry must still serve the old compiled entry: an off
	// plugin is not reloaded, the new code lands on disk only
	if got := gitHostLabel(t, host, "git-off"); got != "Off V1" {
		t.Fatalf("host label = %q, want Off V1 untouched for an off plugin", got)
	}
	disk, err := os.ReadFile(filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo", "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "Off V2") {
		t.Fatalf("checkout index.js does not carry V2: %s", disk)
	}
	row, found, err := st.GetPluginRow(context.Background(), "git-off")
	if err != nil || !found || row.State != "off" {
		t.Fatalf("row after off update = %+v found=%v err=%v, want state off", row, found, err)
	}
}

func TestUpdatePluginFromGitManifestMismatchRejected(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-mismatch", "Mismatch V1")
	v1 := fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, st, dataDir := newGitPluginTestService(t, host)
	if resp := gitInstallRPC(t, svc, "github/testowner/testrepo"); !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}

	fx.writePlugin(t, "", "somebody-else", "Mismatch V2")
	fx.commitAll(t, "v2", "")
	fx.push(t)

	resp := gitUpdateRPC(t, svc, "git-mismatch")
	if resp.GetOk() {
		t.Fatal("manifest id mismatch must be rejected with ok=false")
	}
	if !strings.Contains(resp.GetMessage(), "manifest id") {
		t.Fatalf("message = %q, want manifest id mismatch named", resp.GetMessage())
	}
	if resp.GetRevision() != v1 {
		t.Fatalf("failed update revision = %q, want previous %q", resp.GetRevision(), v1)
	}
	disk, err := os.ReadFile(filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo", "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "Mismatch V1") || strings.Contains(string(disk), "somebody-else") {
		t.Fatalf("old checkout was damaged by the rejected update: %s", disk)
	}
	row, found, err := st.GetPluginRow(context.Background(), "git-mismatch")
	if err != nil || !found {
		t.Fatalf("row missing: found=%v err=%v", found, err)
	}
	if got := gitRowManifestLabel(t, row); got != "Mismatch V1" {
		t.Fatalf("row manifest label = %q, want unchanged Mismatch V1", got)
	}
}

// gitReloadFailHost is a PluginLister whose Reload fails exactly once: the
// release candidate compiles clean (the staging check passes) but the live
// reload blows up, which is the rollback trigger under test
type gitReloadFailHost struct {
	mu          sync.Mutex
	manifest    pluginrt.Manifest
	state       pluginrt.State
	reloadCalls int
}

func (h *gitReloadFailHost) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{Manifest: h.manifest, State: h.state}}
}

func (h *gitReloadFailHost) CapabilitiesOf(id string) []pluginrt.Capability { return nil }

func (h *gitReloadFailHost) PluginStateOf(id string) (pluginrt.State, bool) {
	return h.state, true
}

func (h *gitReloadFailHost) SetPluginEnabled(ctx context.Context, id string, enabled bool) error {
	if enabled {
		h.state = pluginrt.StateActive
	} else {
		h.state = pluginrt.StateOff
	}
	return nil
}

func (h *gitReloadFailHost) Reload(ctx context.Context, id string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.reloadCalls++
	if h.reloadCalls == 1 {
		return errors.New("simulated reload failure")
	}
	return nil
}

func (h *gitReloadFailHost) ScanWithPaths(ctx context.Context, paths []string) error {
	return nil
}

func TestUpdatePluginFromGitReloadFailureRollsBack(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-rollback", "Rollback V1")
	v1 := fx.commitAll(t, "v1", "")
	fx.publish(t)

	realHost := newGitPluginEmptyHost(t)
	svc, st, dataDir := newGitPluginTestService(t, realHost)
	if resp := gitInstallRPC(t, svc, "github/testowner/testrepo"); !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	ctx := context.Background()
	if err := st.SetPluginRowState(ctx, "git-rollback", "active"); err != nil {
		t.Fatal(err)
	}
	fake := &gitReloadFailHost{
		manifest: pluginrt.Manifest{ID: "git-rollback", Label: "Rollback V1"},
		state:    pluginrt.StateActive,
	}
	svc.deps.Plugins = fake

	fx.writePlugin(t, "", "git-rollback", "Rollback V2")
	fx.commitAll(t, "v2", "")
	fx.push(t)

	resp := gitUpdateRPC(t, svc, "git-rollback")
	if resp.GetOk() {
		t.Fatal("a failed reload must answer ok=false after rollback")
	}
	if !strings.Contains(resp.GetMessage(), "failed to reload") {
		t.Fatalf("message = %q, want reload failure named", resp.GetMessage())
	}
	// One failed reload of the new code plus one reload of the restored old
	if fake.reloadCalls != 2 {
		t.Fatalf("reload calls = %d, want 2 (new code, then restored old code)", fake.reloadCalls)
	}
	disk, err := os.ReadFile(filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo", "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "Rollback V1") || strings.Contains(string(disk), "Rollback V2") {
		t.Fatalf("checkout after rollback is not the old code: %s", disk)
	}
	if got := gitHeadRevision(filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo")); got != v1 {
		t.Fatalf("checkout HEAD after rollback = %q, want %q", got, v1)
	}
	row, found, err := st.GetPluginRow(ctx, "git-rollback")
	if err != nil || !found {
		t.Fatalf("row missing: found=%v err=%v", found, err)
	}
	if got := gitRowManifestLabel(t, row); got != "Rollback V1" {
		t.Fatalf("row manifest label = %q, want unchanged Rollback V1", got)
	}
}

func TestUpdatePluginFromGitConcurrentSerialized(t *testing.T) {
	fx := newGitPluginFixture(t)
	fx.writePlugin(t, "", "git-concurrent", "Conc V1")
	fx.commitAll(t, "v1", "")
	fx.publish(t)

	host := newGitPluginEmptyHost(t)
	svc, _, dataDir := newGitPluginTestService(t, host)
	if resp := gitInstallRPC(t, svc, "github/testowner/testrepo"); !resp.GetOk() {
		t.Fatalf("install failed: %q", resp.GetMessage())
	}
	fx.writePlugin(t, "", "git-concurrent", "Conc V2")
	v2 := fx.commitAll(t, "v2", "")
	fx.push(t)

	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			_, err := svc.AgentUpdatePluginFromGit(context.Background(), "git-concurrent")
			errs[slot] = err
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent update %d failed: %v", i, err)
		}
	}
	dest := filepath.Join(dataDir, "plugins", "github", "testowner", "testrepo")
	if got := gitHeadRevision(dest); got != v2 {
		t.Fatalf("final HEAD = %q, want %q", got, v2)
	}
	disk, err := os.ReadFile(filepath.Join(dest, "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "Conc V2") {
		t.Fatalf("final checkout does not carry V2: %s", disk)
	}
}

func TestUpdatePluginFromGitRejectsNonGitAndUnknown(t *testing.T) {
	host := newGitPluginEmptyHost(t)
	svc, st, _ := newGitPluginTestService(t, host)
	ctx := context.Background()
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: "local-one", Source: "dir:local-one", State: "off", Manifest: "{}",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AgentUpdatePluginFromGit(ctx, "local-one"); err == nil || !strings.Contains(err.Error(), "not a git plugin") {
		t.Fatalf("dir plugin update err = %v, want not a git plugin", err)
	}
	if _, err := svc.AgentUpdatePluginFromGit(ctx, "nosuch"); err == nil || !strings.Contains(err.Error(), "not registered") {
		t.Fatalf("unknown plugin update err = %v, want not registered", err)
	}
	resp := gitUpdateRPC(t, svc, "local-one")
	if resp.GetOk() {
		t.Fatal("RPC update of a dir plugin must answer ok=false")
	}
}
