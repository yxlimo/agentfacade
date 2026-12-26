// Transparent envelope encryption for the secrets table plus one-way
// gateway API key storage, wired at the store boundary so no caller ever
// handles ciphertext and no plaintext secret reaches the database file
// comments in this file explain why a choice was made rather than what the
// code does, and never carry key material or plaintext in errors
package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"agentfacade/internal/secretcrypto"
)

const (
	// gatewayKeysSecretID is the secrets row holding the front-door API
	// keys, shared with the admin face that manages it
	gatewayKeysSecretID = "keys:clients"
	// gatewayKeyKind marks rows whose data is an HMAC hash payload rather
	// than an encrypted secret, so reads return it verbatim and migration
	// never tries to seal a hash as if it were a credential
	gatewayKeyKind = "gateway_key"
	// secretEncVersion is the envelope version written for sealed rows;
	// version 0 is reserved for legacy plaintext and gateway HMAC rows
	secretEncVersion = 1
)

// rawSecretRow is one secrets row exactly as stored, before any decryption
type rawSecretRow struct {
	ID         string
	Kind       string
	Data       string
	UpdatedAt  int64
	EncVersion int
	KeyVersion int
	Nonce      []byte
	WrappedDEK []byte
	DEKNonce   []byte
}

const rawSecretCols = "id, kind, data, updated_at, enc_version, key_version, nonce, wrapped_dek, dek_nonce"

type secretScanner interface {
	Scan(dest ...any) error
}

func scanRawSecret(sc secretScanner) (rawSecretRow, error) {
	var r rawSecretRow
	// The blob columns are scanned through []byte holders because NULL
	// nonce columns on legacy rows must read as empty, not as an error
	err := sc.Scan(&r.ID, &r.Kind, &r.Data, &r.UpdatedAt, &r.EncVersion, &r.KeyVersion, &r.Nonce, &r.WrappedDEK, &r.DEKNonce)
	if err != nil {
		return rawSecretRow{}, err
	}
	return r, nil
}

func (s *Store) readRawSecret(ctx context.Context, id string) (rawSecretRow, bool, error) {
	raw, err := scanRawSecret(s.db.QueryRowContext(ctx,
		"SELECT "+rawSecretCols+" FROM secrets WHERE id = ?", id))
	if err == sql.ErrNoRows {
		return rawSecretRow{}, false, nil
	}
	if err != nil {
		return rawSecretRow{}, false, fmt.Errorf("store: get secret %q: %w", id, err)
	}
	return raw, true, nil
}

func (s *Store) readAllRawSecrets(ctx context.Context) ([]rawSecretRow, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT "+rawSecretCols+" FROM secrets ORDER BY id")
	if err != nil {
		return nil, fmt.Errorf("store: read secrets: %w", err)
	}
	defer rows.Close()
	out := []rawSecretRow{}
	for rows.Next() {
		raw, err := scanRawSecret(rows)
		if err != nil {
			return nil, fmt.Errorf("store: scan secret: %w", err)
		}
		out = append(out, raw)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: read secrets: %w", err)
	}
	return out, nil
}

// purposeForSecret maps a row kind to its purpose subkey, because deriving
// independent subkeys per kind keeps one kind's leak from exposing another
func purposeForSecret(id, kind string) secretcrypto.Purpose {
	switch {
	case kind == gatewayKeyKind || id == gatewayKeysSecretID:
		return secretcrypto.PurposeGatewayKey
	case kind == "session":
		return secretcrypto.PurposeSession
	case kind == "key":
		return secretcrypto.PurposeProviderKey
	default:
		return secretcrypto.PurposeAccountField
	}
}

// aadKind returns the kind bound into the envelope AAD, substituting the
// plugin default kind for an empty stored kind because the AAD must name a
// field and the substitution is identical on the seal and open paths
func aadKind(kind string) string {
	if kind == "" {
		return "secret"
	}
	return kind
}

func (s *Store) requireKeyring() error {
	if s == nil || s.keyring == nil {
		return errors.New("store: secret keyring is not configured")
	}
	return nil
}

// openSecretRow decrypts one stored row, returning legacy plaintext and
// gateway HMAC payloads verbatim because those rows predate sealing or
// hold a one-way hash that must never be treated as ciphertext
func (s *Store) openSecretRow(r rawSecretRow) (string, error) {
	if r.Kind == gatewayKeyKind {
		return r.Data, nil
	}
	switch r.EncVersion {
	case 0:
		return r.Data, nil
	case secretEncVersion:
		if err := s.requireKeyring(); err != nil {
			return "", err
		}
		ciphertext, err := base64.StdEncoding.DecodeString(r.Data)
		if err != nil {
			return "", fmt.Errorf("store: decode secret %q ciphertext: %w", r.ID, err)
		}
		plain, err := s.keyring.Open(purposeForSecret(r.ID, r.Kind), r.ID, aadKind(r.Kind), secretcrypto.Envelope{
			Version:    secretEncVersion,
			KeyVersion: r.KeyVersion,
			Nonce:      r.Nonce,
			WrappedDEK: r.WrappedDEK,
			DEKNonce:   r.DEKNonce,
			Ciphertext: ciphertext,
		})
		if err != nil {
			return "", fmt.Errorf("store: decrypt secret %q: %w", r.ID, err)
		}
		return string(plain), nil
	default:
		return "", fmt.Errorf("store: secret %q has unsupported enc_version %d", r.ID, r.EncVersion)
	}
}

// sealSecret encrypts plaintext for one row under the current key version
func (s *Store) sealSecret(id, kind, plaintext string) (secretcrypto.Envelope, error) {
	if err := s.requireKeyring(); err != nil {
		return secretcrypto.Envelope{}, err
	}
	return s.keyring.Seal(purposeForSecret(id, kind), id, aadKind(kind), []byte(plaintext))
}

type secretExecer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

const upsertSecretSQL = `
	INSERT INTO secrets (id, kind, data, updated_at, enc_version, key_version, nonce, wrapped_dek, dek_nonce)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, data = excluded.data,
		updated_at = excluded.updated_at, enc_version = excluded.enc_version,
		key_version = excluded.key_version, nonce = excluded.nonce,
		wrapped_dek = excluded.wrapped_dek, dek_nonce = excluded.dek_nonce`

// execUpsertSecret writes one already-prepared row through ex
func execUpsertSecret(ctx context.Context, ex secretExecer, r rawSecretRow) error {
	_, err := ex.ExecContext(ctx, upsertSecretSQL,
		r.ID, r.Kind, r.Data, r.UpdatedAt, r.EncVersion, r.KeyVersion, r.Nonce, r.WrappedDEK, r.DEKNonce)
	if err != nil {
		return fmt.Errorf("store: write secret %q: %w", r.ID, err)
	}
	return nil
}

// writeSecret seals plaintext and upserts the row, or stores a gateway
// HMAC payload verbatim because a hash must not be sealed as a credential
func (s *Store) writeSecret(ctx context.Context, id, kind, data string, updatedAt int64) error {
	if kind == gatewayKeyKind {
		keyVersion := 1
		if s.keyring != nil {
			keyVersion = s.keyring.CurrentVersion()
		}
		return execUpsertSecret(ctx, s.db, rawSecretRow{
			ID: id, Kind: kind, Data: data, UpdatedAt: updatedAt,
			EncVersion: 0, KeyVersion: keyVersion,
		})
	}
	env, err := s.sealSecret(id, kind, data)
	if err != nil {
		return err
	}
	return execUpsertSecret(ctx, s.db, rawSecretRow{
		ID: id, Kind: kind, Data: base64.StdEncoding.EncodeToString(env.Ciphertext),
		UpdatedAt: updatedAt, EncVersion: secretEncVersion, KeyVersion: env.KeyVersion,
		Nonce: env.Nonce, WrappedDEK: env.WrappedDEK, DEKNonce: env.DEKNonce,
	})
}

// writeSecretRows re-seals the given rows under the current key version in
// one transaction, preserving each row's kind and updated_at because a
// migration rewrite must not look like a caller write
func (s *Store) writeSecretRows(ctx context.Context, rows []rawSecretRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin secret migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	for _, r := range rows {
		plain, err := s.openSecretRow(r)
		if err != nil {
			return err
		}
		env, err := s.sealSecret(r.ID, r.Kind, plain)
		if err != nil {
			return err
		}
		if err := execUpsertSecret(ctx, tx, rawSecretRow{
			ID: r.ID, Kind: r.Kind, Data: base64.StdEncoding.EncodeToString(env.Ciphertext),
			UpdatedAt: r.UpdatedAt, EncVersion: secretEncVersion, KeyVersion: env.KeyVersion,
			Nonce: env.Nonce, WrappedDEK: env.WrappedDEK, DEKNonce: env.DEKNonce,
		}); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit secret migration: %w", err)
	}
	return nil
}

// migrateSecretsEncryption is the startup leg of ReencryptSecrets
func (s *Store) migrateSecretsEncryption(ctx context.Context) error {
	_, err := s.ReencryptSecrets(ctx)
	return err
}

// ReencryptSecrets rewrites every plaintext or stale-key-version secret row
// under the current key version inside one transaction, and converts the
// legacy gateway key payload to HMAC form, because a partial rewrite would
// leave some rows readable only by a key the operator may be retiring
// A failure anywhere rolls the whole transaction back so the database
// never holds a half-migrated mix of plaintext and ciphertext rows
// After a successful rewrite the WAL is checkpointed away and the file is
// rebuilt with VACUUM because retired plaintext pages would otherwise
// survive in free pages long after the rows changed
func (s *Store) ReencryptSecrets(ctx context.Context) (int, error) {
	if err := s.requireKeyring(); err != nil {
		return 0, err
	}
	current := s.keyring.CurrentVersion()
	rows, err := s.readAllRawSecrets(ctx)
	if err != nil {
		return 0, err
	}
	changed := 0
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("store: begin secrets re-encryption: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	for _, r := range rows {
		if r.Kind == gatewayKeyKind {
			continue
		}
		if r.ID == gatewayKeysSecretID {
			plain, err := s.openSecretRow(r)
			if err != nil {
				return 0, err
			}
			values := decodeGatewayKeyValues(plain)
			hashes := make(map[string]string, len(values))
			for name, value := range values {
				if strings.HasPrefix(value, "hmac-sha256:v1:") {
					hashes[name] = value
					continue
				}
				h := s.keyring.HashGatewayKey(value)
				if h == "" {
					return 0, fmt.Errorf("store: hash legacy gateway key %q failed", name)
				}
				hashes[name] = h
			}
			data, err := json.Marshal(map[string]any{"keys": hashes})
			if err != nil {
				return 0, fmt.Errorf("store: encode gateway key hashes: %w", err)
			}
			if err := execUpsertSecret(ctx, tx, rawSecretRow{
				ID: r.ID, Kind: gatewayKeyKind, Data: string(data), UpdatedAt: r.UpdatedAt,
				EncVersion: 0, KeyVersion: current,
			}); err != nil {
				return 0, err
			}
			changed++
			continue
		}
		if r.EncVersion == secretEncVersion && r.KeyVersion == current {
			continue
		}
		plain, err := s.openSecretRow(r)
		if err != nil {
			return 0, err
		}
		env, err := s.sealSecret(r.ID, r.Kind, plain)
		if err != nil {
			return 0, err
		}
		if err := execUpsertSecret(ctx, tx, rawSecretRow{
			ID: r.ID, Kind: r.Kind, Data: base64.StdEncoding.EncodeToString(env.Ciphertext),
			UpdatedAt: r.UpdatedAt, EncVersion: secretEncVersion, KeyVersion: env.KeyVersion,
			Nonce: env.Nonce, WrappedDEK: env.WrappedDEK, DEKNonce: env.DEKNonce,
		}); err != nil {
			return 0, err
		}
		changed++
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("store: commit secrets re-encryption: %w", err)
	}
	if changed > 0 {
		if err := s.cleanupAfterSecretsMigration(ctx); err != nil {
			return changed, err
		}
	}
	return changed, nil
}

// cleanupAfterSecretsMigration zeroes free pages, truncates the WAL and
// rebuilds the database file so no retired plaintext survives on disk
func (s *Store) cleanupAfterSecretsMigration(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, "PRAGMA secure_delete = ON"); err != nil {
		return fmt.Errorf("store: enable secure_delete: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)"); err != nil {
		return fmt.Errorf("store: wal checkpoint after secrets migration: %w", err)
	}
	if _, err := s.db.ExecContext(ctx, "VACUUM"); err != nil {
		return fmt.Errorf("store: vacuum after secrets migration: %w", err)
	}
	return nil
}

// gatewayKeyPayload is the stored shape for gateway key hashes, keeping the
// legacy {"keys":{name:value}} envelope so tooling that inspects the row
// keeps its bearings while the values become one-way hashes
type gatewayKeyPayload struct {
	Keys map[string]string `json:"keys"`
}

// decodeGatewayKeyValues reads named key values from a stored gateway
// payload, tolerating a bare single value for rows written outside the
// JSON shape because dropping a credential on a parse miss would lock out
// every caller at once
func decodeGatewayKeyValues(data string) map[string]string {
	if strings.TrimSpace(data) == "" {
		return map[string]string{}
	}
	var p gatewayKeyPayload
	if err := json.Unmarshal([]byte(data), &p); err == nil && p.Keys != nil {
		return p.Keys
	}
	return map[string]string{"default": data}
}

// SetGatewayAPIKey stores a one-way HMAC of the key under the current
// gateway subkey, replacing any previous gateway key row whole because the
// panel manages exactly one front-door credential
func (s *Store) SetGatewayAPIKey(ctx context.Context, key string) error {
	if err := s.requireKeyring(); err != nil {
		return err
	}
	hash := s.keyring.HashGatewayKey(key)
	if hash == "" {
		return errors.New("store: hash gateway api key failed")
	}
	data, err := json.Marshal(gatewayKeyPayload{Keys: map[string]string{"default": hash}})
	if err != nil {
		return fmt.Errorf("store: encode gateway api key hash: %w", err)
	}
	return s.writeSecret(ctx, gatewayKeysSecretID, gatewayKeyKind, string(data), time.Now().UTC().UnixMilli())
}

// VerifyGatewayAPIKey reports whether candidate matches any stored gateway
// key, comparing against every stored hash without early exit because a
// first-match return would leak which credential matched through timing
// Legacy plaintext values are still honored through constant-time compare
// until the startup migration converts them, so an unmigrated database
// keeps serving instead of locking every caller out
func (s *Store) VerifyGatewayAPIKey(ctx context.Context, candidate string) (bool, error) {
	if candidate == "" {
		return false, nil
	}
	raw, found, err := s.readRawSecret(ctx, gatewayKeysSecretID)
	if err != nil || !found {
		return false, err
	}
	plain, err := s.openSecretRow(raw)
	if err != nil {
		return false, err
	}
	matched := false
	for _, value := range decodeGatewayKeyValues(plain) {
		if value == "" {
			continue
		}
		if strings.HasPrefix(value, "hmac-sha256:v1:") {
			if s.keyring != nil && s.keyring.VerifyGatewayKey(candidate, value) {
				matched = true
			}
			continue
		}
		if subtle.ConstantTimeCompare([]byte(candidate), []byte(value)) == 1 {
			matched = true
		}
	}
	return matched, nil
}

// GatewayAPIKeyHashes returns the stored HMAC values in key-name order for
// inspection and tests, never plaintext because plaintext is not stored
func (s *Store) GatewayAPIKeyHashes(ctx context.Context) ([]string, error) {
	raw, found, err := s.readRawSecret(ctx, gatewayKeysSecretID)
	if err != nil || !found {
		return nil, err
	}
	plain, err := s.openSecretRow(raw)
	if err != nil {
		return nil, err
	}
	values := decodeGatewayKeyValues(plain)
	names := make([]string, 0, len(values))
	for name := range values {
		names = append(names, name)
	}
	sort.Strings(names)
	out := []string{}
	for _, name := range names {
		if v := values[name]; v != "" {
			out = append(out, v)
		}
	}
	return out, nil
}
