package admin

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// Git plugin sources (design sections 5.7, 5.9, 6.1-6.3): a plugin row may
// point at a GitHub repository, optionally into a subdirectory of it and
// optionally pinned to a ref. The canonical stored form is
// github/<owner>/<repo>[/<subpath>][@<ref>]; the legacy github:<owner>/<repo>
// spelling stays readable so rows written before this face keep loading.
//
// Downloads land in a staging clone first, get their manifest compiled and
// checked there, and only then replace the live checkout with a rename, so
// a failed download or a failed reload can never leave the old checkout
// half-written

// pluginGitFailure is a user-facing failure of a git plugin operation: the
// RPC answers ok=false with its message instead of a Connect error, the
// same split SetPluginState uses for compile failures
type pluginGitFailure struct {
	msg string
}

func (e *pluginGitFailure) Error() string { return e.msg }

func gitFailuref(format string, args ...any) error {
	return &pluginGitFailure{msg: scrubCredentialText(fmt.Sprintf(format, args...), nil)}
}

// scrubGitText runs every git-derived error or log string through the
// credential scrubber: clone output can echo the remote URL, and a URL
// someone pasted must never carry credentials into logs or answers
func scrubGitText(text string) string {
	return scrubCredentialText(text, nil)
}

// Package-level per-checkout locks serialize install/update work on the
// same repository checkout: the service struct carries no such field (its
// definition lives outside this file's scope) and tests construct services
// directly, so the lock registry lives here keyed by checkout path
var (
	pluginGitLocksMu sync.Mutex
	pluginGitLocks   = map[string]*sync.Mutex{}
)

func pluginGitLock(key string) *sync.Mutex {
	pluginGitLocksMu.Lock()
	defer pluginGitLocksMu.Unlock()
	mu, ok := pluginGitLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		pluginGitLocks[key] = mu
	}
	return mu
}

// pluginReloader is the host face an active plugin update needs; the
// PluginLister interface does not carry it, so it is asserted locally and
// *pluginrt.Host satisfies it
type pluginReloader interface {
	Reload(ctx context.Context, id string) error
}

// pluginScannerFace is the host face a fresh install uses to register the
// new plugin without a restart; *pluginrt.Host satisfies it
type pluginScannerFace interface {
	ScanWithPaths(ctx context.Context, extraPaths []string) error
}

// PluginGitSource is one parsed git plugin source
type PluginGitSource struct {
	Owner       string
	Repo        string
	Subpath     string // slash-separated, empty for a repository-root plugin
	Ref         string
	RefExplicit bool
}

// RepoPath is <owner>/<repo>, the part every remote URL is built from
func (s PluginGitSource) RepoPath() string { return s.Owner + "/" + s.Repo }

// Canonical renders the stored form github/<owner>/<repo>[/<subpath>][@<ref>]
func (s PluginGitSource) Canonical() string {
	out := "github/" + s.RepoPath()
	if s.Subpath != "" {
		out += "/" + s.Subpath
	}
	if s.RefExplicit && s.Ref != "" {
		out += "@" + s.Ref
	}
	return out
}

// CheckoutDir is the local repository cache directory for this source
func (s PluginGitSource) CheckoutDir(dataDir string) string {
	return filepath.Join(dataDir, "plugins", "github", s.Owner, s.Repo)
}

// PluginDir is the directory the host loads this plugin from: the checkout
// plus the optional subpath
func (s PluginGitSource) PluginDir(dataDir string) string {
	dir := s.CheckoutDir(dataDir)
	if s.Subpath == "" {
		return dir
	}
	return filepath.Join(dir, filepath.FromSlash(s.Subpath))
}

var (
	gitOwnerRe = regexp.MustCompile(`^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$`)
	gitRepoRe  = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	gitRefRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._\-/]*$`)
	gitHexRe   = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
)

// ParsePluginGitSource normalizes every accepted spelling into
// PluginGitSource: a github.com URL (with an optional /tree/<ref>/<subpath>
// tail), github/<owner>/<repo>[/<subpath>][@<ref>], github.com/<owner>/<repo>
// and the legacy github:<owner>/<repo>. Anything carrying a path escape, an
// empty segment, a backslash or an illegal ref is rejected
func ParsePluginGitSource(raw string) (PluginGitSource, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return PluginGitSource{}, fmt.Errorf("plugin git source is empty")
	}
	if strings.Contains(s, "\\") {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q contains a backslash", s)
	}
	if strings.ContainsAny(s, " \t\r\n") {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q contains whitespace", s)
	}
	if strings.Contains(s, "://") {
		return parseGitHubURLSource(s)
	}
	rest := s
	switch {
	case strings.HasPrefix(rest, "github:"):
		rest = strings.TrimPrefix(rest, "github:")
	case strings.HasPrefix(rest, "github/"):
		rest = strings.TrimPrefix(rest, "github/")
	case strings.HasPrefix(rest, "github.com/"):
		rest = strings.TrimPrefix(rest, "github.com/")
	default:
		return PluginGitSource{}, fmt.Errorf("plugin git source %q is not a github source", s)
	}
	return parseGitSourceRest(rest, s)
}

func parseGitHubURLSource(raw string) (PluginGitSource, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q: %w", raw, err)
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q scheme must be http or https", raw)
	}
	if u.User != nil {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q must not carry credentials", raw)
	}
	host := strings.ToLower(u.Hostname())
	if host != "github.com" && host != "www.github.com" {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q host must be github.com", raw)
	}
	segs := splitGitPath(u.Path)
	if len(segs) < 2 {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q needs <owner>/<repo>", raw)
	}
	src := PluginGitSource{Owner: segs[0], Repo: strings.TrimSuffix(segs[1], ".git")}
	rest := segs[2:]
	if len(rest) > 0 && rest[0] == "tree" {
		if len(rest) < 2 {
			return PluginGitSource{}, fmt.Errorf("plugin git source %q tree URL needs a ref", raw)
		}
		src.Ref = rest[1]
		src.RefExplicit = true
		rest = rest[2:]
		src.Subpath = strings.Join(rest, "/")
	} else if joined := strings.Join(rest, "/"); joined != "" {
		sub, ref, explicit, err := splitGitRefSuffix(joined)
		if err != nil {
			return PluginGitSource{}, fmt.Errorf("plugin git source %q: %w", raw, err)
		}
		src.Subpath = sub
		src.Ref = ref
		src.RefExplicit = explicit
	}
	if err := validatePluginGitSource(src); err != nil {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q: %w", raw, err)
	}
	return src, nil
}

func parseGitSourceRest(rest, raw string) (PluginGitSource, error) {
	if strings.HasPrefix(rest, "/") {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q must not be an absolute path", raw)
	}
	body, ref, explicit, err := splitGitRefSuffix(rest)
	if err != nil {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q: %w", raw, err)
	}
	segs := strings.Split(body, "/")
	if len(segs) < 2 {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q needs <owner>/<repo>", raw)
	}
	src := PluginGitSource{
		Owner:       segs[0],
		Repo:        strings.TrimSuffix(segs[1], ".git"),
		Subpath:     strings.Join(segs[2:], "/"),
		Ref:         ref,
		RefExplicit: explicit,
	}
	if err := validatePluginGitSource(src); err != nil {
		return PluginGitSource{}, fmt.Errorf("plugin git source %q: %w", raw, err)
	}
	return src, nil
}

// splitGitPath splits a URL path into its non-root segments: a pasted URL
// may end in a slash, which is framing, not an empty segment
func splitGitPath(p string) []string {
	p = strings.Trim(p, "/")
	if p == "" {
		return nil
	}
	return strings.Split(p, "/")
}

// splitGitRefSuffix cuts a trailing @<ref> off a shorthand remainder; the
// last @ wins because a subpath segment never carries one by contract
func splitGitRefSuffix(s string) (body, ref string, explicit bool, err error) {
	idx := strings.LastIndex(s, "@")
	if idx < 0 {
		return s, "", false, nil
	}
	ref = s[idx+1:]
	if ref == "" {
		return "", "", false, fmt.Errorf("ref after @ is empty")
	}
	return s[:idx], ref, true, nil
}

func validatePluginGitSource(src PluginGitSource) error {
	if !gitOwnerRe.MatchString(src.Owner) {
		return fmt.Errorf("invalid owner %q", src.Owner)
	}
	if src.Repo == "" || src.Repo == "." || src.Repo == ".." || strings.Contains(src.Repo, "..") || !gitRepoRe.MatchString(src.Repo) {
		return fmt.Errorf("invalid repo %q", src.Repo)
	}
	if src.Subpath != "" {
		for _, seg := range strings.Split(src.Subpath, "/") {
			if seg == "" {
				return fmt.Errorf("subpath %q has an empty segment", src.Subpath)
			}
			if seg == "." || seg == ".." || strings.Contains(seg, "..") {
				return fmt.Errorf("subpath %q contains a path escape", src.Subpath)
			}
			if strings.Contains(seg, ":") {
				return fmt.Errorf("subpath %q contains an illegal segment %q", src.Subpath, seg)
			}
		}
	}
	if src.RefExplicit {
		if err := validateGitRef(src.Ref); err != nil {
			return err
		}
	}
	return nil
}

func validateGitRef(ref string) error {
	if ref == "" || len(ref) > 200 {
		return fmt.Errorf("invalid ref %q", ref)
	}
	if !gitRefRe.MatchString(ref) {
		return fmt.Errorf("invalid ref %q", ref)
	}
	if strings.Contains(ref, "..") || strings.Contains(ref, "//") || strings.Contains(ref, "@{") {
		return fmt.Errorf("invalid ref %q", ref)
	}
	if strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".") || strings.HasSuffix(ref, ".lock") {
		return fmt.Errorf("invalid ref %q", ref)
	}
	return nil
}

// IsPluginGitSource reports whether a stored row source is a git source in
// either spelling; dir: rows and everything else answer false
func IsPluginGitSource(raw string) bool {
	_, err := ParsePluginGitSource(raw)
	return err == nil
}

// gitRemoteURL builds the clone URL for a source: FACADE_GIT_BASE_URL
// replaces https://github.com/ for tests and mirrors, the same override the
// startup checkout path has always honored
func gitRemoteURL(src PluginGitSource) string {
	base := strings.TrimSpace(os.Getenv("FACADE_GIT_BASE_URL"))
	if base == "" {
		base = "https://github.com/"
	}
	if !strings.HasSuffix(base, "/") {
		base += "/"
	}
	return base + src.RepoPath() + ".git"
}

// gitRunEnv drops inherited GIT_* variables: they outrank the working
// directory and would steer test clones into the caller's repository
func gitRunEnv() []string {
	env := []string{}
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "GIT_") {
			continue
		}
		env = append(env, kv)
	}
	return env
}

func runGit(ctx context.Context, dir string, args ...string) (string, error) {
	cloneCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	full := append([]string{}, args...)
	if dir != "" {
		full = append([]string{"-C", dir}, full...)
	}
	cmd := exec.CommandContext(cloneCtx, "git", full...)
	cmd.Env = gitRunEnv()
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, scrubGitText(strings.TrimSpace(string(out))))
	}
	return strings.TrimSpace(string(out)), nil
}

// gitHeadRevision reads a checkout's HEAD; a missing or unreadable checkout
// answers "" so callers can treat "no previous revision" as changed
func gitHeadRevision(dir string) string {
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		return ""
	}
	out, err := runGit(context.Background(), dir, "rev-parse", "HEAD")
	if err != nil {
		return ""
	}
	return out
}

type semverTag struct {
	tag        string
	core       [3]int
	prerelease string
}

func parseSemverTag(tag string) (semverTag, bool) {
	v := strings.TrimPrefix(tag, "v")
	v = strings.TrimPrefix(v, "V")
	if idx := strings.Index(v, "+"); idx >= 0 {
		v = v[:idx]
	}
	pre := ""
	if idx := strings.Index(v, "-"); idx >= 0 {
		pre = v[idx+1:]
		v = v[:idx]
		if pre == "" {
			return semverTag{}, false
		}
	}
	parts := strings.Split(v, ".")
	if len(parts) < 1 || len(parts) > 3 {
		return semverTag{}, false
	}
	out := semverTag{tag: tag, prerelease: pre}
	for i, p := range parts {
		if p == "" {
			return semverTag{}, false
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || strconv.Itoa(n) != p {
			return semverTag{}, false
		}
		out.core[i] = n
	}
	return out, true
}

// compareSemver orders two version tags by semantic version: numeric core
// first, a release above any of its prereleases, prerelease fields compared
// numerically where numeric and lexically otherwise
func compareSemver(a, b semverTag) int {
	for i := 0; i < 3; i++ {
		if a.core[i] != b.core[i] {
			if a.core[i] < b.core[i] {
				return -1
			}
			return 1
		}
	}
	if a.prerelease == b.prerelease {
		return 0
	}
	if a.prerelease == "" {
		return 1
	}
	if b.prerelease == "" {
		return -1
	}
	ap := strings.Split(a.prerelease, ".")
	bp := strings.Split(b.prerelease, ".")
	for i := 0; i < len(ap) && i < len(bp); i++ {
		if ap[i] == bp[i] {
			continue
		}
		an, aErr := strconv.Atoi(ap[i])
		bn, bErr := strconv.Atoi(bp[i])
		if aErr == nil && bErr == nil {
			if an < bn {
				return -1
			}
			return 1
		}
		if aErr == nil {
			return -1
		}
		if bErr == nil {
			return 1
		}
		if ap[i] < bp[i] {
			return -1
		}
		return 1
	}
	if len(ap) < len(bp) {
		return -1
	}
	if len(ap) > len(bp) {
		return 1
	}
	return 0
}

func highestSemverTag(tags []string) (string, bool) {
	var best semverTag
	found := false
	for _, t := range tags {
		sv, ok := parseSemverTag(t)
		if !ok {
			continue
		}
		if !found || compareSemver(sv, best) > 0 {
			best = sv
			found = true
		}
	}
	return best.tag, found
}

func listRemoteTags(ctx context.Context, remote string) ([]string, error) {
	out, err := runGit(ctx, "", "ls-remote", "--tags", "--refs", "--", remote)
	if err != nil {
		return nil, err
	}
	tags := []string{}
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Fields(line)
		if len(parts) != 2 {
			continue
		}
		if name, ok := strings.CutPrefix(parts[1], "refs/tags/"); ok && name != "" {
			tags = append(tags, name)
		}
	}
	return tags, nil
}

// cloneResolvedRepo clones src into dest (which must not exist yet) at the
// resolved ref and answers the resulting HEAD revision: an explicit ref is
// used as given, otherwise tags win — highest semantic-version tag first,
// then the newest remaining tag — and only a tag-less repository falls back
// to the default-branch HEAD
func cloneResolvedRepo(ctx context.Context, src PluginGitSource, dest string) (string, error) {
	remote := gitRemoteURL(src)
	if src.RefExplicit {
		if gitHexRe.MatchString(src.Ref) {
			if _, err := runGit(ctx, "", "clone", "--", remote, dest); err != nil {
				return "", err
			}
			if _, err := runGit(ctx, dest, "checkout", "--detach", src.Ref); err != nil {
				return "", err
			}
		} else if _, err := runGit(ctx, "", "clone", "--depth", "1", "--branch", src.Ref, "--", remote, dest); err != nil {
			return "", err
		}
	} else {
		tags, err := listRemoteTags(ctx, remote)
		if err != nil {
			return "", err
		}
		switch {
		case func() bool { _, ok := highestSemverTag(tags); return ok }():
			tag, _ := highestSemverTag(tags)
			if _, err := runGit(ctx, "", "clone", "--depth", "1", "--branch", tag, "--", remote, dest); err != nil {
				return "", err
			}
		case len(tags) > 0:
			// No version-shaped tag: the newest tag by creator date wins,
			// which needs tag history a shallow clone does not carry
			if _, err := runGit(ctx, "", "clone", "--", remote, dest); err != nil {
				return "", err
			}
			latest, err := runGit(ctx, dest, "tag", "--sort=-creatordate")
			if err != nil {
				return "", err
			}
			if first := strings.SplitN(latest, "\n", 2)[0]; first != "" {
				if _, err := runGit(ctx, dest, "checkout", "--detach", first); err != nil {
					return "", err
				}
			}
		default:
			if _, err := runGit(ctx, "", "clone", "--depth", "1", "--", remote, dest); err != nil {
				return "", err
			}
		}
	}
	rev := gitHeadRevision(dest)
	if rev == "" {
		return "", fmt.Errorf("git clone %s produced no HEAD", remote)
	}
	return rev, nil
}

// stagingRootOf is the download scratch area under the plugins directory:
// clones land here so the final rename into the cache stays on one
// filesystem and is therefore atomic
func stagingRootOf(dataDir string) string {
	return filepath.Join(dataDir, "plugins", ".staging")
}

func uniqueStagingSibling(root, prefix string) (string, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return filepath.Join(root, prefix+hex.EncodeToString(buf[:])), nil
}

// stageGitClone clones src into a fresh staging directory; the caller owns
// cleanup of the returned root once the checkout has been swapped in (or
// rejected)
func stageGitClone(ctx context.Context, dataDir string, src PluginGitSource) (tmpRoot, repoDir, revision string, err error) {
	root := stagingRootOf(dataDir)
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", "", "", err
	}
	tmpRoot, err = os.MkdirTemp(root, "clone-*")
	if err != nil {
		return "", "", "", err
	}
	repoDir = filepath.Join(tmpRoot, "repo")
	revision, err = cloneResolvedRepo(ctx, src, repoDir)
	if err != nil {
		_ = os.RemoveAll(tmpRoot)
		return "", "", "", err
	}
	return tmpRoot, repoDir, revision, nil
}

// swapCheckoutIntoCache atomically replaces dest with the staged repo dir:
// the old checkout moves aside first and comes back if the rename in fails;
// the returned backup path (empty when there was no old checkout) stays
// alive until the caller decides the new checkout is good
func swapCheckoutIntoCache(stagedRepo, dest, stagingRoot string) (backup string, err error) {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return "", err
	}
	if _, err := os.Stat(dest); err != nil {
		if !os.IsNotExist(err) {
			return "", err
		}
		if err := os.Rename(stagedRepo, dest); err != nil {
			return "", err
		}
		return "", nil
	}
	backup, err = uniqueStagingSibling(stagingRoot, "backup-")
	if err != nil {
		return "", err
	}
	if err := os.Rename(dest, backup); err != nil {
		return "", err
	}
	if err := os.Rename(stagedRepo, dest); err != nil {
		_ = os.Rename(backup, dest)
		return "", err
	}
	return backup, nil
}

// restoreCheckout puts a backup checkout back where dest currently sits
// (the failed new checkout is discarded first); an empty backup means
// there was no old checkout, so dest is simply removed
func restoreCheckout(dest, backup string) error {
	if err := os.RemoveAll(dest); err != nil {
		return err
	}
	if backup == "" {
		return nil
	}
	return os.Rename(backup, dest)
}

func discardBackup(backup string) {
	if backup != "" {
		_ = os.RemoveAll(backup)
	}
}

// resolvePluginDirInside checks a plugin directory against its repository
// root after following symlinks: a subpath that escapes the checkout via a
// symlink is rejected before anything loads it
func resolvePluginDirInside(repoRoot, pluginDir string) (string, error) {
	rootAbs, err := filepath.EvalSymlinks(repoRoot)
	if err != nil {
		return "", fmt.Errorf("plugin checkout %s: %w", repoRoot, err)
	}
	dirAbs, err := filepath.EvalSymlinks(pluginDir)
	if err != nil {
		return "", fmt.Errorf("plugin directory %s: %w", pluginDir, err)
	}
	if dirAbs != rootAbs && !strings.HasPrefix(dirAbs, rootAbs+string(os.PathSeparator)) {
		return "", fmt.Errorf("plugin directory %s escapes its repository checkout", pluginDir)
	}
	return dirAbs, nil
}

// compilePluginManifestDir compiles one plugin directory with a throwaway
// host over the same loader the startup scan uses and answers its manifest:
// compiling untrusted freshly-downloaded code in the one-shot host keeps the
// live registry untouched until the checkout is accepted
func compilePluginManifestDir(ctx context.Context, pluginDir string) (pluginrt.Manifest, error) {
	host := pluginrt.NewHost(nil, pluginrt.HostOptions{
		AllowInternal: true,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err := host.ScanWithPaths(ctx, []string{pluginDir}); err != nil {
		return pluginrt.Manifest{}, fmt.Errorf("plugin manifest load: %w", err)
	}
	list := host.List()
	if len(list) == 0 {
		return pluginrt.Manifest{}, fmt.Errorf("no plugin manifest found in %s", pluginDir)
	}
	p := list[0]
	if p.State == pluginrt.StateFailed || p.Err != nil {
		return pluginrt.Manifest{}, fmt.Errorf("plugin manifest load: %w", p.Err)
	}
	if p.Manifest.ID == "" {
		return pluginrt.Manifest{}, fmt.Errorf("plugin manifest in %s carries no id", pluginDir)
	}
	return p.Manifest, nil
}

func manifestJSONOf(m pluginrt.Manifest) (string, error) {
	raw, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// EnsurePluginGitCheckout reuses the cached checkout for a git source or
// clones it into place on first use, answering the plugin directory (the
// checkout plus subpath) for the host to scan: this is the startup loading
// face cmd/server drives, and it shares the download path below so the two
// can never drift apart
func EnsurePluginGitCheckout(ctx context.Context, dataDir, source string) (string, error) {
	src, err := ParsePluginGitSource(source)
	if err != nil {
		return "", err
	}
	dest := src.CheckoutDir(dataDir)
	pluginDir := src.PluginDir(dataDir)
	if _, err := os.Stat(filepath.Join(dest, ".git")); err == nil {
		if _, err := resolvePluginDirInside(dest, pluginDir); err != nil {
			return "", err
		}
		return pluginDir, nil
	}
	mu := pluginGitLock(dest)
	mu.Lock()
	defer mu.Unlock()
	if _, err := os.Stat(filepath.Join(dest, ".git")); err == nil {
		if _, err := resolvePluginDirInside(dest, pluginDir); err != nil {
			return "", err
		}
		return pluginDir, nil
	}
	tmpRoot, repoDir, _, err := stageGitClone(ctx, dataDir, src)
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	if _, err := resolvePluginDirInside(repoDir, filepath.Join(repoDir, filepath.FromSlash(src.Subpath))); src.Subpath != "" && err != nil {
		return "", err
	}
	backup, err := swapCheckoutIntoCache(repoDir, dest, stagingRootOf(dataDir))
	if err != nil {
		return "", err
	}
	discardBackup(backup)
	if _, err := resolvePluginDirInside(dest, pluginDir); err != nil {
		return "", err
	}
	return pluginDir, nil
}

// AgentPluginUpdateResult is the shared answer of a git plugin update,
// shaped for the agentchat MCP adapter (plugin_update) without dragging
// proto types across the package boundary
type AgentPluginUpdateResult struct {
	PluginID         string
	Source           string
	Revision         string
	PreviousRevision string
	Changed          bool
	Reloaded         bool
}

// AgentUpdatePluginFromGit updates one git-sourced plugin through the same
// implementation behind the UpdatePluginFromGit RPC; on failure it answers
// the partially filled result (ids and previous revision) beside the error
func (s *service) AgentUpdatePluginFromGit(ctx context.Context, pluginID string) (AgentPluginUpdateResult, error) {
	res, err := s.updatePluginFromGit(ctx, pluginID)
	if err != nil {
		return res, err
	}
	return res, nil
}

func (s *service) updatePluginFromGit(ctx context.Context, pluginID string) (AgentPluginUpdateResult, error) {
	start := time.Now()
	res := AgentPluginUpdateResult{PluginID: pluginID}
	st := s.pluginStoreOf()
	if st == nil {
		return res, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	row, found, err := st.GetPluginRow(ctx, pluginID)
	if err != nil {
		return res, err
	}
	if !found {
		return res, gitFailuref("plugin %s is not registered", pluginID)
	}
	src, err := ParsePluginGitSource(row.Source)
	if err != nil {
		return res, gitFailuref("plugin %s is not a git plugin (source %q)", pluginID, row.Source)
	}
	res.Source = src.Canonical()
	dataDir := s.dataDir()
	dest := src.CheckoutDir(dataDir)
	res.PreviousRevision = gitHeadRevision(dest)

	mu := pluginGitLock(dest)
	mu.Lock()
	defer mu.Unlock()

	// A racing install/update may have swapped the checkout while this call
	// waited on the lock: re-read the previous revision from disk now
	res.PreviousRevision = gitHeadRevision(dest)

	tmpRoot, repoDir, revision, err := stageGitClone(ctx, dataDir, src)
	if err != nil {
		slog.Warn("plugin git update download failed", "plugin", pluginID, "source", res.Source, "error", scrubGitText(err.Error()))
		return res, gitFailuref("download plugin %s from %s: %s", pluginID, res.Source, err.Error())
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()

	stagedPluginDir := filepath.Join(repoDir, filepath.FromSlash(src.Subpath))
	if src.Subpath != "" {
		if _, err := resolvePluginDirInside(repoDir, stagedPluginDir); err != nil {
			return res, gitFailuref("%s", err.Error())
		}
	}
	manifest, err := compilePluginManifestDir(ctx, stagedPluginDir)
	if err != nil {
		slog.Warn("plugin git update manifest check failed", "plugin", pluginID, "source", res.Source, "error", scrubGitText(err.Error()))
		return res, gitFailuref("plugin %s update rejected: %s", pluginID, err.Error())
	}
	if manifest.ID != pluginID {
		return res, gitFailuref("plugin %s update rejected: manifest id %q does not match the plugin id", pluginID, manifest.ID)
	}

	res.Revision = revision
	res.Changed = res.PreviousRevision != revision
	backup, err := swapCheckoutIntoCache(repoDir, dest, stagingRootOf(dataDir))
	if err != nil {
		return res, err
	}

	// Reload only an active plugin: the host refuses to reload an off one
	// by design, and an off plugin picks the new code up when it is enabled
	// or the process restarts
	reloaded := false
	if res.Changed && s.pluginNeedsReload(row) {
		if reloader, ok := s.deps.Plugins.(pluginReloader); ok && reloader != nil {
			if err := reloader.Reload(ctx, pluginID); err != nil {
				// Put the old checkout back and reload it so the registry
				// serves the previous code again, never the broken build
				restoreErr := restoreCheckout(dest, backup)
				slog.Warn("plugin git update reload failed, previous checkout restored", "plugin", pluginID, "source", res.Source, "revision", revision, "error", scrubGitText(err.Error()))
				if restoreErr != nil {
					return res, gitFailuref("plugin %s update failed to reload (%s) and the previous checkout could not be restored (%s)", pluginID, err.Error(), restoreErr.Error())
				}
				if rerr := reloader.Reload(ctx, pluginID); rerr != nil {
					slog.Warn("plugin git update rollback reload failed", "plugin", pluginID, "source", res.Source, "error", scrubGitText(rerr.Error()))
				}
				res.Revision = res.PreviousRevision
				res.Changed = false
				return res, gitFailuref("plugin %s update failed to reload: %s", pluginID, err.Error())
			}
			reloaded = true
		}
	}
	res.Reloaded = reloaded
	discardBackup(backup)

	manifestJSON, err := manifestJSONOf(manifest)
	if err != nil {
		return res, err
	}
	// UpsertPluginRow never touches the state column on conflict, so the
	// user's switch survives; the stored source is preserved verbatim
	if err := st.UpsertPluginRow(ctx, store.PluginRow{
		ID: pluginID, Source: row.Source, State: row.State,
		Manifest: manifestJSON, UpdatedAt: time.Now(),
	}); err != nil {
		return res, err
	}
	slog.Info("plugin git update done", "plugin", pluginID, "source", res.Source, "revision", revision, "previous_revision", res.PreviousRevision, "changed", res.Changed, "reloaded", reloaded, "duration_ms", time.Since(start).Milliseconds())
	return res, nil
}

// pluginNeedsReload decides whether an updated plugin must be reloaded in
// the live host: the registry state is the live truth when the host knows
// the plugin, the table state is the fallback
func (s *service) pluginNeedsReload(row store.PluginRow) bool {
	if s.deps.Plugins != nil {
		if st, ok := s.deps.Plugins.PluginStateOf(row.ID); ok {
			return st == pluginrt.StateActive || st == pluginrt.StateFailed
		}
	}
	return row.State == string(pluginrt.StateActive)
}

// InstallPluginFromGit downloads a new plugin from a git source: the row
// lands state=off and the host scan is refreshed so the panel sees it at
// once; a plugin id that is already registered answers ok=false and the
// staged download is discarded without touching the live checkout
func (s *service) InstallPluginFromGit(
	ctx context.Context,
	req *connect.Request[adminv1.InstallPluginFromGitRequest],
) (*connect.Response[adminv1.InstallPluginFromGitResponse], error) {
	start := time.Now()
	st := s.pluginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	rawURL := strings.TrimSpace(req.Msg.GetUrl())
	respondFail := func(msg string, row *store.PluginRow) (*connect.Response[adminv1.InstallPluginFromGitResponse], error) {
		resp := &adminv1.InstallPluginFromGitResponse{Ok: false, Message: scrubGitText(msg)}
		if row != nil {
			resp.Plugin = s.pluginToProto(ctx, *row, nil)
		}
		return connect.NewResponse(resp), nil
	}
	src, err := ParsePluginGitSource(rawURL)
	if err != nil {
		return respondFail(err.Error(), nil)
	}
	dataDir := s.dataDir()
	dest := src.CheckoutDir(dataDir)

	mu := pluginGitLock(dest)
	mu.Lock()
	defer mu.Unlock()

	tmpRoot, repoDir, revision, err := stageGitClone(ctx, dataDir, src)
	if err != nil {
		slog.Warn("plugin git install download failed", "source", src.Canonical(), "error", scrubGitText(err.Error()))
		return respondFail(fmt.Sprintf("download from %s: %s", src.Canonical(), err.Error()), nil)
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()

	stagedPluginDir := filepath.Join(repoDir, filepath.FromSlash(src.Subpath))
	if src.Subpath != "" {
		if _, err := resolvePluginDirInside(repoDir, stagedPluginDir); err != nil {
			return respondFail(err.Error(), nil)
		}
	}
	manifest, err := compilePluginManifestDir(ctx, stagedPluginDir)
	if err != nil {
		slog.Warn("plugin git install manifest check failed", "source", src.Canonical(), "error", scrubGitText(err.Error()))
		return respondFail(fmt.Sprintf("install from %s rejected: %s", src.Canonical(), err.Error()), nil)
	}
	if existing, found, err := st.GetPluginRow(ctx, manifest.ID); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if found {
		return respondFail(fmt.Sprintf("plugin %s is already installed", manifest.ID), &existing)
	}

	pluginDir := src.PluginDir(dataDir)
	backup, err := swapCheckoutIntoCache(repoDir, dest, stagingRootOf(dataDir))
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	rollbackInstall := func() {
		_ = restoreCheckout(dest, backup)
	}
	if err := s.refreshHostAfterInstall(ctx, manifest.ID, pluginDir); err != nil {
		rollbackInstall()
		slog.Warn("plugin git install host refresh failed, checkout rolled back", "plugin", manifest.ID, "source", src.Canonical(), "error", scrubGitText(err.Error()))
		return respondFail(fmt.Sprintf("plugin %s installed but failed to load: %s", manifest.ID, err.Error()), nil)
	}
	discardBackup(backup)

	manifestJSON, err := manifestJSONOf(manifest)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	newRow := store.PluginRow{
		ID: manifest.ID, Source: src.Canonical(), State: string(pluginrt.StateOff),
		Manifest: manifestJSON, UpdatedAt: time.Now(),
	}
	if err := st.UpsertPluginRow(ctx, newRow); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if row, found, err := st.GetPluginRow(ctx, manifest.ID); err == nil && found {
		newRow = row
	}
	slog.Info("plugin git install done", "plugin", manifest.ID, "source", src.Canonical(), "revision", revision, "duration_ms", time.Since(start).Milliseconds())
	return connect.NewResponse(&adminv1.InstallPluginFromGitResponse{
		Ok:     true,
		Plugin: s.pluginToProto(ctx, newRow, nil),
	}), nil
}

// refreshHostAfterInstall rescans the host with the new plugin's directory
// included, forces the new plugin off regardless of the host's startup
// state snapshot, and puts back any previously active plugin the rescan
// flipped off against that stale snapshot
func (s *service) refreshHostAfterInstall(ctx context.Context, pluginID, pluginDir string) error {
	if s.deps.Plugins == nil {
		return nil
	}
	scanner, ok := s.deps.Plugins.(pluginScannerFace)
	if !ok || scanner == nil {
		return nil
	}
	wasActive := map[string]bool{}
	for _, p := range s.deps.Plugins.List() {
		if p.State == pluginrt.StateActive {
			wasActive[p.Manifest.ID] = true
		}
	}
	if err := scanner.ScanWithPaths(ctx, []string{pluginDir}); err != nil {
		return err
	}
	loaded := false
	for _, p := range s.deps.Plugins.List() {
		if p.Manifest.ID != pluginID {
			continue
		}
		loaded = true
		if p.State == pluginrt.StateFailed || p.Err != nil {
			return fmt.Errorf("plugin %s failed to load: %w", pluginID, p.Err)
		}
	}
	if !loaded {
		return fmt.Errorf("plugin %s did not appear after the host rescan", pluginID)
	}
	if err := s.deps.Plugins.SetPluginEnabled(ctx, pluginID, false); err != nil {
		return err
	}
	for id := range wasActive {
		if id == pluginID {
			continue
		}
		if st, known := s.deps.Plugins.PluginStateOf(id); known && st != pluginrt.StateActive {
			if err := s.deps.Plugins.SetPluginEnabled(ctx, id, true); err != nil {
				slog.Warn("plugin git install state restore failed", "plugin", id, "error", scrubGitText(err.Error()))
			}
		}
	}
	return nil
}

// UpdatePluginFromGit updates one git-sourced plugin in place: state is
// preserved, an active plugin reloads in the host (with checkout rollback
// on reload failure), and the answer carries the new revision and whether
// anything changed
func (s *service) UpdatePluginFromGit(
	ctx context.Context,
	req *connect.Request[adminv1.UpdatePluginFromGitRequest],
) (*connect.Response[adminv1.UpdatePluginFromGitResponse], error) {
	pluginID := strings.TrimSpace(req.Msg.GetPluginId())
	st := s.pluginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: plugin write face not wired"))
	}
	rowOf := func() store.PluginRow {
		row, found, err := st.GetPluginRow(ctx, pluginID)
		if err != nil || !found {
			return store.PluginRow{ID: pluginID}
		}
		return row
	}
	res, err := s.updatePluginFromGit(ctx, pluginID)
	if err != nil {
		var failure *pluginGitFailure
		if errors.As(err, &failure) {
			return connect.NewResponse(&adminv1.UpdatePluginFromGitResponse{
				Ok:       false,
				Message:  scrubGitText(failure.msg),
				Plugin:   s.pluginToProto(ctx, rowOf(), nil),
				Revision: res.PreviousRevision,
				Changed:  false,
			}), nil
		}
		return nil, err
	}
	return connect.NewResponse(&adminv1.UpdatePluginFromGitResponse{
		Ok:       true,
		Plugin:   s.pluginToProto(ctx, rowOf(), nil),
		Revision: res.Revision,
		Changed:  res.Changed,
	}), nil
}
