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
//	MasterKey FACADE_MASTER_KEY   $DataDir/master.key (0600,         secrets at rest
//	                              generated on first boot)
//	MasterKeyVersion FACADE_MASTER_KEY_VERSION 1                     secrets at rest
//	MasterKeyOldVersions FACADE_MASTER_KEY_V<n>  (none)               secrets at rest
//	                              or $DataDir/master.key.v<n> files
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
	// MasterKey is the raw FACADE_MASTER_KEY value for the current key
	// version; empty means the master.key file under DataDir is the source
	// It must never be logged because it decrypts every stored secret
	MasterKey string
	// MasterKeyVersion is the version FACADE_MASTER_KEY (or master.key)
	// belongs to; envelopes record it so rotation can keep old versions
	// readable beside the current one
	MasterKeyVersion int
	// MasterKeyOldVersions holds FACADE_MASTER_KEY_V<n> values by version
	// for decrypting secrets sealed before the latest rotation
	MasterKeyOldVersions map[int]string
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
		case "FACADE_MASTER_KEY":
			return "masterkey", value
		case "FACADE_MASTER_KEY_VERSION":
			return "masterkeyversion", value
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

	// The master key version is validated here so a mistyped rotation
	// setting refuses startup at config load instead of sealing new secrets
	// under an unparseable version that older rows can never address
	masterKeyVersion := 1
	if raw := strings.TrimSpace(k.String("masterkeyversion")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 {
			return nil, fmt.Errorf("FACADE_MASTER_KEY_VERSION: invalid key version %q", raw)
		}
		masterKeyVersion = v
	}
	// Old-version keys use a numbered suffix the fixed koanf keys cannot
	// express, so they are scanned from the environment directly because
	// a rotation must be able to name any previous version
	oldVersions := scanMasterKeyOldVersions(os.Environ())

	c := &Config{
		Host:                 host,
		Port:                 port,
		LogLevel:             logLevel,
		MasterKey:            strings.TrimSpace(k.String("masterkey")),
		MasterKeyVersion:     masterKeyVersion,
		MasterKeyOldVersions: oldVersions,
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
// from environ entries, ignoring malformed names and empty values because an
// unset old version simply means no ciphertext survives from that era
func scanMasterKeyOldVersions(environ []string) map[int]string {
	out := map[int]string{}
	for _, entry := range environ {
		name, value, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(value) == "" {
			continue
		}
		m := masterKeyOldVersionName.FindStringSubmatch(name)
		if m == nil {
			continue
		}
		version, err := strconv.Atoi(m[1])
		if err != nil || version < 1 {
			continue
		}
		out[version] = strings.TrimSpace(value)
	}
	return out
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

// SecretKeyring builds the secretcrypto keyring for this config, preferring
// FACADE_MASTER_KEY over the data-dir master.key file because an explicit
// environment key lets operators rotate without touching the data dir
// A malformed environment key, a malformed old version, or a master.key
// file with wider than 0600 permissions fails closed with an error and no
// fallback, because silently generating a different key would orphan every
// stored secret behind an error nobody can connect to its cause
func (c *Config) SecretKeyring() (*secretcrypto.Keyring, error) {
	if c == nil {
		return nil, fmt.Errorf("secretcrypto: nil config")
	}
	version := c.MasterKeyVersion
	if version < 1 {
		version = 1
	}
	keys := map[int][]byte{}

	if raw := strings.TrimSpace(c.MasterKey); raw != "" {
		current, err := secretcrypto.ParseMasterKey(raw)
		if err != nil {
			return nil, fmt.Errorf("FACADE_MASTER_KEY: %w", err)
		}
		keys[version] = current
	} else {
		key, err := secretcrypto.LoadOrCreateMasterKeyFile(filepath.Join(c.DataDirPath(), "master.key"))
		if err != nil {
			return nil, err
		}
		keys[version] = key
	}

	for v, raw := range c.MasterKeyOldVersions {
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
	if err := c.addMasterKeyVersionFiles(keys, version); err != nil {
		return nil, err
	}

	return secretcrypto.NewKeyring(version, keys)
}

// sameKey compares two master keys in constant time because an early-exit
// comparison would leak how many leading bytes matched
func sameKey(a, b []byte) bool {
	return subtle.ConstantTimeCompare(a, b) == 1
}

// addMasterKeyVersionFiles loads master.key.v<n> sidecars into keys, skipping
// the current version file because master.key itself already carries it and
// a disagreeing sidecar would mean two different current keys exist
func (c *Config) addMasterKeyVersionFiles(keys map[int][]byte, currentVersion int) error {
	entries, err := os.ReadDir(c.DataDirPath())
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
			continue
		}
		key, err := secretcrypto.LoadMasterKeyFile(filepath.Join(c.DataDirPath(), entry.Name()))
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
// data directory, because store.Open receives only the directory and must
// resolve the same master key source the server config resolved
func LoadSecretKeyring(dataDir string) (*secretcrypto.Keyring, error) {
	version, err := parseMasterKeyVersion(os.Getenv("FACADE_MASTER_KEY_VERSION"))
	if err != nil {
		return nil, err
	}
	c := &Config{
		DataDir:              dataDir,
		MasterKey:            strings.TrimSpace(os.Getenv("FACADE_MASTER_KEY")),
		MasterKeyVersion:     version,
		MasterKeyOldVersions: scanMasterKeyOldVersions(os.Environ()),
	}
	return c.SecretKeyring()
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
