package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/go-cmp/cmp"
)

// 口径源（派单）：FACADE_DATA_DIR > /data(存在) > ~/.agentfacade；
// FACADE_PORT 优先于 ROUTER_PORT、默认 6450、越界报错带键名；Snapshot Get/Store。

// cleanEnv pins every env key Load reads so the host environment
// (and ../.agentfacade defaults) cannot leak into a case. Empty string
// means "unset" for Load (its env provider skips empty values).
func cleanEnv(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	for k, v := range map[string]string{
		"FACADE_DATA_DIR":           "",
		"FACADE_PORT":               "",
		"ROUTER_PORT":               "",
		"FACADE_HOST":               "",
		"FACADE_LOG_LEVEL":          "",
		"FACADE_MASTER_KEY":         "",
		"FACADE_MASTER_KEY_VERSION": "",
		"FACADE_MASTER_KEY_V1":      "",
		"FACADE_MASTER_KEY_V2":      "",
		"HOME":                      home,
	} {
		t.Setenv(k, v)
	}
	return home
}

func mustAbs(t *testing.T, p string) string {
	t.Helper()
	abs, err := filepath.Abs(p)
	if err != nil {
		t.Fatalf("Abs(%q): %v", p, err)
	}
	return abs
}

// TestLoadDefaults: no env at all -> documented defaults, and the data
// dir falls to ~/.agentfacade on a host without /data.
func TestLoadDefaults(t *testing.T) {
	home := cleanEnv(t)
	if _, err := os.Stat("/data"); err == nil {
		t.Skip("/data exists on this host: default-dir expectation would be /data")
	}
	got, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	want := &Config{
		DataDir:              filepath.Join(home, ".agentfacade"),
		Host:                 "0.0.0.0",
		Port:                 6450,
		LogLevel:             "info",
		MasterKeyVersion:     1,
		MasterKeyOldVersions: map[int]string{},
	}
	if diff := cmp.Diff(want, got); diff != "" {
		t.Fatalf("defaults mismatch (-want +got):\n%s", diff)
	}
}

// TestLoadDataDirChain covers the head of the fallback chain that is
// host-independent: FACADE_DATA_DIR wins and is stored absolute.
func TestLoadDataDirChain(t *testing.T) {
	t.Run("env wins over home fallback", func(t *testing.T) {
		cleanEnv(t)
		dir := filepath.Join(t.TempDir(), "data")
		t.Setenv("FACADE_DATA_DIR", dir)
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if diff := cmp.Diff(dir, got.DataDir); diff != "" {
			t.Fatalf("DataDir (-want +got):\n%s", diff)
		}
	})

	t.Run("relative env is made absolute", func(t *testing.T) {
		cleanEnv(t)
		t.Setenv("FACADE_DATA_DIR", "reldata")
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if want := mustAbs(t, "reldata"); want != got.DataDir || !filepath.IsAbs(got.DataDir) {
			t.Fatalf("DataDir = %q, want absolute %q", got.DataDir, want)
		}
	})

	t.Run("whitespace-only env counts as unset", func(t *testing.T) {
		home := cleanEnv(t)
		if _, err := os.Stat("/data"); err == nil {
			t.Skip("/data exists on this host")
		}
		t.Setenv("FACADE_DATA_DIR", "   ")
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if want := filepath.Join(home, ".agentfacade"); want != got.DataDir {
			t.Fatalf("DataDir = %q, want %q", got.DataDir, want)
		}
	})
}

// TestLoadPortPrecedenceAndValidation: FACADE_PORT > ROUTER_PORT >
// default 6450; invalid/out-of-range errors name the offending key.
func TestLoadPortPrecedenceAndValidation(t *testing.T) {
	cases := []struct {
		name       string
		facadePort string
		routerPort string
		wantPort   int
		wantErrKey string // "" = must succeed
		wantErrSub string
	}{
		{name: "default when neither set", wantPort: 6450},
		{name: "ROUTER_PORT used when FACADE_PORT unset", routerPort: "7001", wantPort: 7001},
		{name: "FACADE_PORT wins over ROUTER_PORT", facadePort: "8001", routerPort: "7001", wantPort: 8001},
		{name: "empty FACADE_PORT falls back to ROUTER_PORT", facadePort: "  ", routerPort: "7002", wantPort: 7002},
		{name: "lower boundary 1 valid", facadePort: "1", wantPort: 1},
		{name: "upper boundary 65535 valid", facadePort: "65535", wantPort: 65535},
		{name: "non-numeric FACADE_PORT errors with key", facadePort: "abc", wantErrKey: "FACADE_PORT", wantErrSub: `"abc"`},
		{name: "non-numeric ROUTER_PORT errors with legacy key", routerPort: "xyz", wantErrKey: "ROUTER_PORT", wantErrSub: `"xyz"`},
		{name: "zero out of range", facadePort: "0", wantErrKey: "FACADE_PORT", wantErrSub: "out of range"},
		{name: "65536 out of range", facadePort: "65536", wantErrKey: "FACADE_PORT", wantErrSub: "65536"},
		{name: "negative out of range names ROUTER_PORT when only it is set", routerPort: "-5", wantErrKey: "ROUTER_PORT", wantErrSub: "out of range"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cleanEnv(t)
			if tc.facadePort != "" {
				t.Setenv("FACADE_PORT", tc.facadePort)
			}
			if tc.routerPort != "" {
				t.Setenv("ROUTER_PORT", tc.routerPort)
			}
			got, err := Load()
			if tc.wantErrKey != "" {
				if err == nil {
					t.Fatalf("Load succeeded with %+v, want error naming %s", got, tc.wantErrKey)
				}
				if !strings.Contains(err.Error(), tc.wantErrKey) {
					t.Fatalf("error %q does not name key %s", err, tc.wantErrKey)
				}
				if tc.wantErrSub != "" && !strings.Contains(err.Error(), tc.wantErrSub) {
					t.Fatalf("error %q does not contain %q", err, tc.wantErrSub)
				}
				if got != nil {
					t.Fatalf("Load returned non-nil config on error: %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if got.Port != tc.wantPort {
				t.Fatalf("Port = %d, want %d", got.Port, tc.wantPort)
			}
		})
	}
}

// TestLoadHostAndLogLevel: env overrides, level normalization, unknown
// level fallback, and unknown FACADE_* keys ignored (never an error).
func TestLoadHostAndLogLevel(t *testing.T) {
	t.Run("host and level from env; level lowercased", func(t *testing.T) {
		cleanEnv(t)
		t.Setenv("FACADE_HOST", "127.0.0.1")
		t.Setenv("FACADE_LOG_LEVEL", "DEBUG")
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if got.Host != "127.0.0.1" || got.LogLevel != "debug" {
			t.Fatalf("got host=%q level=%q, want 127.0.0.1/debug", got.Host, got.LogLevel)
		}
	})

	t.Run("unknown level falls back to info", func(t *testing.T) {
		cleanEnv(t)
		t.Setenv("FACADE_LOG_LEVEL", "chatty")
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if got.LogLevel != "info" {
			t.Fatalf("LogLevel = %q, want info", got.LogLevel)
		}
	})

	t.Run("unknown FACADE_* keys ignored", func(t *testing.T) {
		cleanEnv(t)
		t.Setenv("FACADE_SOMETHING_ELSE", "whatever")
		t.Setenv("FACADE_PORTX", "1")
		got, err := Load()
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if got.Port != 6450 {
			t.Fatalf("Port = %d, want default 6450", got.Port)
		}
	})
}

// TestSnapshotGetStore: the atomic snapshot surface — initial nil,
// store-then-get returns the stored config, re-store replaces it,
// and a nil receiver is a safe no-op.
func TestSnapshotGetStore(t *testing.T) {
	t.Run("new snapshot with config returns it", func(t *testing.T) {
		c := &Config{DataDir: "/tmp/x", Host: "h", Port: 1, LogLevel: "debug"}
		s := NewSnapshot(c)
		if got := s.Get(); got != c {
			t.Fatalf("Get() = %p, want stored %p", got, c)
		}
	})

	t.Run("snapshot of nil gets nil until stored", func(t *testing.T) {
		s := NewSnapshot(nil)
		if got := s.Get(); got != nil {
			t.Fatalf("Get() = %+v, want nil", got)
		}
		c := &Config{Port: 6450}
		s.Store(c)
		if got := s.Get(); got != c {
			t.Fatalf("after Store, Get() = %p, want %p", got, c)
		}
	})

	t.Run("store replaces previous snapshot", func(t *testing.T) {
		s := NewSnapshot(&Config{Port: 1})
		next := &Config{Port: 2, Host: "new"}
		s.Store(next)
		if diff := cmp.Diff(next, s.Get()); diff != "" {
			t.Fatalf("Get after re-Store (-want +got):\n%s", diff)
		}
	})

	t.Run("zero snapshot gets nil", func(t *testing.T) {
		var s Snapshot
		if got := s.Get(); got != nil {
			t.Fatalf("Get() = %+v, want nil", got)
		}
	})

	t.Run("nil snapshot receiver is safe", func(t *testing.T) {
		var s *Snapshot
		if got := s.Get(); got != nil {
			t.Fatalf("nil Get() = %+v, want nil", got)
		}
		s.Store(&Config{Port: 1}) // must not panic
	})
}

// TestDataDirPath: manually built configs still resolve absolute;
// empty/nil config falls back to the env chain.
func TestDataDirPath(t *testing.T) {
	t.Run("relative stored dir becomes absolute", func(t *testing.T) {
		cleanEnv(t)
		c := &Config{DataDir: "rel/path"}
		if want := mustAbs(t, "rel/path"); c.DataDirPath() != want {
			t.Fatalf("DataDirPath() = %q, want %q", c.DataDirPath(), want)
		}
	})

	t.Run("empty dir falls back to FACADE_DATA_DIR", func(t *testing.T) {
		cleanEnv(t)
		dir := filepath.Join(t.TempDir(), "envdir")
		t.Setenv("FACADE_DATA_DIR", dir)
		if got := (&Config{}).DataDirPath(); got != dir {
			t.Fatalf("DataDirPath() = %q, want env dir %q", got, dir)
		}
	})

	t.Run("nil config falls back to FACADE_DATA_DIR", func(t *testing.T) {
		cleanEnv(t)
		dir := filepath.Join(t.TempDir(), "envdir")
		t.Setenv("FACADE_DATA_DIR", dir)
		var c *Config
		if got := c.DataDirPath(); got != dir {
			t.Fatalf("nil DataDirPath() = %q, want %q", got, dir)
		}
	})
}
