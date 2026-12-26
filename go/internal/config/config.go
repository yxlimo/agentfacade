// Package config loads AgentFacade runtime configuration.
//
// Owner table (one Config field per FACADE_* env key; unrecognized
// FACADE_* keys are ignored, never an error):
//
//	Field     Env key             Default                            Owner
//	DataDir   FACADE_DATA_DIR     /data if it exists, else           paths/data-dir
//	                              ~/.agentfacade
//	Host      FACADE_HOST         0.0.0.0                            http listen
//	Port      FACADE_PORT,        6450                               http listen
//	          ROUTER_PORT (legacy alias, FACADE_PORT wins)
//	LogLevel  FACADE_LOG_LEVEL    info                               logging
//	MasterKey (none)          — not a Config field: the secret keyring
//	                              is resolved only by LoadSecretKeyring
//	                              from FACADE_MASTER_KEY,
//	                              FACADE_MASTER_KEY_VERSION and
//	                              FACADE_MASTER_KEY_V<n> env values, or
//	                              the $DataDir/master.key file plus
//	                              master.key.v<n> sidecars
//
// Sources, highest precedence first: env > DB (reserved) > file
// (reserved) > defaults. This package currently lands env + defaults
// only; the DB and file providers are reserved insertion points
// between the env load and the defaults below (a DB-backed provider
// reading the settings table, and a file provider + parser), and are
// intentionally not wired yet.
package config

import (
	"crypto/subtle"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/knadh/koanf/providers/env"
	"github.com/knadh/koanf/v2"

	"agentfacade/internal/secretcrypto"
)

// Config is the resolved runtime configuration. DataDir is stored as
// an absolute path by Load; see DataDirPath for manually built values.
type Config struct {
	DataDir  string // FACADE_DATA_DIR > /data (when it exists) > ~/.agentfacade
	Host     string // FACADE_HOST, default 0.0.0.0
	Port     int    // FACADE_PORT / ROUTER_PORT, default 6450
	LogLevel string // FACADE_LOG_LEVEL, default info
}

const (
	defaultHost     = "0.0.0.0"
	defaultPort     = 6450
	defaultLogLevel = "info"
)

// Load reads the environment through koanf (env > DB reserved > file
// reserved > defaults), applies the data-dir fallback chain, and
// validates the port. Errors carry the offending env key name.
func Load() (*Config, error) {
	k := koanf.New(".")

	// Defaults layer (lowest precedence). DataDir's default is the
	// fallback chain itself, computed when no env value is present.
	k.Set("host", defaultHost)
	k.Set("port", defaultPort)
	k.Set("loglevel", defaultLogLevel)

	// Legacy alias first, so FACADE_PORT (loaded next) wins regardless
	// of os.Environ ordering.
	if err := k.Load(env.ProviderWithValue("ROUTER_", "", func(key, value string) (string, any) {
		if key == "ROUTER_PORT" && strings.TrimSpace(value) != "" {
			return "port", value
		}
		return "", nil
	}), nil); err != nil {
		return nil, fmt.Errorf("ROUTER_PORT: %w", err)
	}

	if err := k.Load(env.ProviderWithValue("FACADE_", "", func(key, value string) (string, any) {
		if strings.TrimSpace(value) == "" {
			return "", nil // empty means unset, as in 旧 TS 版 readEnvValue
		}
		switch key {
		case "FACADE_DATA_DIR":
			return "datadir", value
		case "FACADE_HOST":
			return "host", value
		case "FACADE_PORT":
			return "port", value
		case "FACADE_LOG_LEVEL":
			return "loglevel", value
		}
		return "", nil // unrecognized FACADE_* keys are ignored
	}), nil); err != nil {
		return nil, fmt.Errorf("FACADE_*: %w", err)
	}

	portStr := strings.TrimSpace(k.String("port"))
	port, err := strconv.Atoi(portStr)
	if err != nil {
		key := "FACADE_PORT"
		if os.Getenv("FACADE_PORT") == "" {
			key = "ROUTER_PORT"
		}
		return nil, fmt.Errorf("%s: invalid port %q: %w", key, portStr, err)
	}
	if port < 1 || port > 65535 {
		key := "FACADE_PORT"
		if os.Getenv("FACADE_PORT") == "" {
			key = "ROUTER_PORT"
		}
		return nil, fmt.Errorf("%s: port %d out of range 1-65535", key, port)
	}

	host := strings.TrimSpace(k.String("host"))
	if host == "" {
		host = defaultHost
	}

	// Unknown levels fall back to info, mirroring 旧 TS 版 log.ts.
	logLevel := strings.ToLower(strings.TrimSpace(k.String("loglevel")))
	switch logLevel {
	case "debug", "info", "warn", "warning", "error", "silent":
	default:
		logLevel = defaultLogLevel
	}

	// The master key environment is deliberately not parsed here,
	// because LoadSecretKeyring is the single resolver for it and a
	// second parse in Load would let the two disagree silently

	c := &Config{
		Host:     host,
		Port:     port,
		LogLevel: logLevel,
	}
	if dir := k.String("datadir"); strings.TrimSpace(dir) != "" {
		c.DataDir = strings.TrimSpace(dir)
	} else {
		c.DataDir = resolveDataDir()
	}
	if abs, err := filepath.Abs(c.DataDir); err == nil {
		c.DataDir = abs
	}
	return c, nil
}

// resolveDataDir mirrors 旧 TS 版/lib/core/paths.ts dataDir():
// $FACADE_DATA_DIR, else /data when it exists, else ~/.agentfacade.
func resolveDataDir() string {
	if v := os.Getenv("FACADE_DATA_DIR"); strings.TrimSpace(v) != "" {
		return v
	}
	if _, err := os.Stat("/data"); err == nil {
		return "/data"
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = "."
	}
	return filepath.Join(home, ".agentfacade")
}

// DataDirPath returns the resolved absolute data directory.
func (c *Config) DataDirPath() string {
	if c == nil {
		return resolveDataDir()
	}
	dir := c.DataDir
	if strings.TrimSpace(dir) == "" {
		dir = resolveDataDir()
	}
	if abs, err := filepath.Abs(dir); err == nil {
		return abs
	}
	return filepath.Clean(dir)
}

// masterKeyOldVersionName matches FACADE_MASTER_KEY_V<n> because rotation
// names previous key versions by number and every such variable must be
// picked up without a code change per version
var masterKeyOldVersionName = regexp.MustCompile(`^FACADE_MASTER_KEY_V([0-9]+)$`)

// masterKeyVersionFileName matches master.key.v<n> sidecar files holding
// previous versions for file-based rotation
var masterKeyVersionFileName = regexp.MustCompile(`^master\.key\.v([0-9]+)$`)

// scanMasterKeyOldVersions extracts FACADE_MASTER_KEY_V<n> values by version
// from environ entries, ignoring empty values because an unset old version
// simply means no ciphertext survives from that era
// A non-empty value under a malformed V<n> name is an error rather than a
// skip, because silently dropping a rotation key the operator believes is
// loaded would orphan every secret sealed under that version
func scanMasterKeyOldVersions(environ []string) (map[int]string, error) {
	out := map[int]string{}
	for _, entry := range environ {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(value) == "" {
			continue
		}
		if name == "FACADE_MASTER_KEY_VERSION" || !strings.HasPrefix(name, "FACADE_MASTER_KEY_V") {
			continue
		}
		m := masterKeyOldVersionName.FindStringSubmatch(name)
		if m == nil {
			return nil, fmt.Errorf("%s: malformed master key version name", name)
		}
		version, err := strconv.Atoi(m[1])
		if err != nil || version < 1 {
			return nil, fmt.Errorf("%s: invalid master key version %q", name, m[1])
		}
		out[version] = strings.TrimSpace(value)
	}
	return out, nil
}

// parseMasterKeyVersion validates an env-provided version number because a
// version the keyring would reject must fail at load, not at first seal
func parseMasterKeyVersion(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 1, nil
	}
	v, err := strconv.Atoi(trimmed)
	if err != nil || v < 1 {
		return 0, fmt.Errorf("FACADE_MASTER_KEY_VERSION: invalid key version %q", trimmed)
	}
	return v, nil
}

// buildSecretKeyring assembles the keyring from the single master-key
// source, preferring the FACADE_MASTER_KEY environment value over the
// data-dir master.key file because an explicit environment key lets
// operators rotate without touching the data dir
// A malformed environment key, a malformed old version, a conflicting
// duplicate version, or a master.key file with wider than 0600
// permissions fails closed with an error and no fallback, because silently
// generating a different key would orphan every stored secret behind an
// error nobody can connect to its cause
// A current version below 1 is rejected rather than clamped to 1, because
// clamping would seal new rows under a version the operator never named
// while older rows keep addressing the version they were sealed under
func buildSecretKeyring(dataDir, currentRaw string, version int, oldVersions map[int]string) (*secretcrypto.Keyring, error) {
	if version < 1 {
		return nil, fmt.Errorf("FACADE_MASTER_KEY_VERSION: invalid key version %d", version)
	}
	keys := map[int][]byte{}

	if raw := strings.TrimSpace(currentRaw); raw != "" {
		current, err := secretcrypto.ParseMasterKey(raw)
		if err != nil {
			return nil, fmt.Errorf("FACADE_MASTER_KEY: %w", err)
		}
		keys[version] = current
	} else {
		key, err := secretcrypto.LoadOrCreateMasterKeyFile(filepath.Join(dataDir, "master.key"))
		if err != nil {
			return nil, err
		}
		keys[version] = key
	}

	for v, raw := range oldVersions {
		if v < 1 {
			return nil, fmt.Errorf("FACADE_MASTER_KEY_V%d: invalid master key version %d", v, v)
		}
		old, err := secretcrypto.ParseMasterKey(raw)
		if err != nil {
			return nil, fmt.Errorf("FACADE_MASTER_KEY_V%d: %w", v, err)
		}
		if existing, ok := keys[v]; ok {
			// The same version arriving from two sources must agree,
			// because picking either one silently would orphan rows
			// sealed under the other
			if !sameKey(existing, old) {
				return nil, fmt.Errorf("secretcrypto: conflicting keys for version %d", v)
			}
			continue
		}
		keys[v] = old
	}

	// Previous versions may also live beside master.key as master.key.v<n>
	// files, because file-based rotation renames the old file aside instead
	// of exporting it through the environment
	if err := addMasterKeyVersionFiles(dataDir, keys); err != nil {
		return nil, err
	}

	return secretcrypto.NewKeyring(version, keys)
}

// sameKey compares two master keys in constant time because an early-exit
// comparison would leak how many leading bytes matched
func sameKey(a, b []byte) bool {
	return subtle.ConstantTimeCompare(a, b) == 1
}

// addMasterKeyVersionFiles loads every master.key.v<n> sidecar in dataDir
// into keys, including one naming the current version, because the sidecar
// set is the file-based rotation record and a current-version sidecar that
// disagrees with the key already loaded means two different current keys
// exist, which must be a conflict error rather than a silent pick
// A sidecar naming version 0 is an error rather than a skip, because no
// envelope can ever address version 0 and its presence means a mistyped
// rotation file the operator believes is protecting old rows
func addMasterKeyVersionFiles(dataDir string, keys map[int][]byte) error {
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("secretcrypto: read data dir for master key versions: %w", err)
	}
	for _, entry := range entries {
		m := masterKeyVersionFileName.FindStringSubmatch(entry.Name())
		if m == nil {
			continue
		}
		version, err := strconv.Atoi(m[1])
		if err != nil || version < 1 {
			return fmt.Errorf("secretcrypto: master key sidecar %s: invalid key version %q", entry.Name(), m[1])
		}
		key, err := secretcrypto.LoadMasterKeyFile(filepath.Join(dataDir, entry.Name()))
		if err != nil {
			return err
		}
		if existing, ok := keys[version]; ok {
			if !sameKey(existing, key) {
				return fmt.Errorf("secretcrypto: conflicting keys for version %d", version)
			}
			continue
		}
		keys[version] = key
	}
	return nil
}

// LoadSecretKeyring builds a keyring straight from the environment for a
// data directory, because it is the single production resolver for master
// key material: FACADE_MASTER_KEY (current version named by
// FACADE_MASTER_KEY_VERSION, default 1) wins over the data-dir master.key
// file, FACADE_MASTER_KEY_V<n> values and master.key.v<n> sidecars supply
// previous versions, and any malformed or conflicting input fails closed
func LoadSecretKeyring(dataDir string) (*secretcrypto.Keyring, error) {
	version, err := parseMasterKeyVersion(os.Getenv("FACADE_MASTER_KEY_VERSION"))
	if err != nil {
		return nil, err
	}
	oldVersions, err := scanMasterKeyOldVersions(os.Environ())
	if err != nil {
		return nil, err
	}
	return buildSecretKeyring(dataDir, strings.TrimSpace(os.Getenv("FACADE_MASTER_KEY")), version, oldVersions)
}

// Snapshot is an atomically-swapped *Config: one snapshot per
// request, with Store as the (future) hot-reload write surface.
type Snapshot struct {
	p atomic.Pointer[Config]
}

// NewSnapshot returns a Snapshot holding c (may be nil).
func NewSnapshot(c *Config) *Snapshot {
	s := &Snapshot{}
	s.p.Store(c)
	return s
}

// Get returns the current config snapshot, or nil if none was stored.
func (s *Snapshot) Get() *Config {
	if s == nil {
		return nil
	}
	return s.p.Load()
}

// Store replaces the current snapshot (hot-reload write surface;
// callers wire this later).
func (s *Snapshot) Store(c *Config) {
	if s == nil {
		return
	}
	s.p.Store(c)
}
