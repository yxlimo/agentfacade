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
	"log/slog"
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
	// pendingCleanupConfigKey is the durable marker, stored in the config
	// table in the same transaction as a secrets migration commit, that
	// tells the next startup a VACUUM cleanup is still owed because a
	// crash between commit and cleanup would otherwise leave retired
	// plaintext pages on disk forever once no row needs rewriting again
	pendingCleanupConfigKey = "secrets.pending_cleanup"
)

// isGatewayHashRow reports whether r is the one row allowed to hold an
// unsealed HMAC payload, because widening the bypass to any row carrying
// the gateway_key kind would let arbitrary credentials land as plaintext
// that no migration ever seals
func isGatewayHashRow(r rawSecretRow) bool {
	return r.ID == gatewayKeysSecretID && r.Kind == gatewayKeyKind
}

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
	return readRawSecretFrom(ctx, s.db, id)
}

// secretQuerier abstracts *sql.DB and *sql.Tx for the reads that must run
// inside the migration transaction itself, because a snapshot taken before
// BEGIN can be overtaken by a concurrent write that the migration then
// overwrites with stale plaintext
type secretQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// readRawSecretFrom reads one row through q so the caller decides whether
// the read shares the migration transaction or stands alone
func readRawSecretFrom(ctx context.Context, q secretQuerier, id string) (rawSecretRow, bool, error) {
	raw, err := scanRawSecret(q.QueryRowContext(ctx,
		"SELECT "+rawSecretCols+" FROM secrets WHERE id = ?", id))
	if err == sql.ErrNoRows {
		return rawSecretRow{}, false, nil
	}
	if err != nil {
		return rawSecretRow{}, false, fmt.Errorf("store: get secret %q: %w", id, err)
	}
	return raw, true, nil
}

// readAllRawSecretsFrom reads every row through q in id order so a
// migration can hold one snapshot for its whole transaction
func readAllRawSecretsFrom(ctx context.Context, q secretQuerier) ([]rawSecretRow, error) {
	rows, err := q.QueryContext(ctx, "SELECT "+rawSecretCols+" FROM secrets ORDER BY id")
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

// setPendingCleanup records the owed VACUUM cleanup through ex, so placing
// it inside the migration transaction makes the marker commit atomically
// with the rewritten rows and survive a crash before the cleanup runs
// Migrate must precede this call because the config table is created by
// schemaSQL: on an unmigrated bare database this fails closed with a
// missing-table error rather than silently dropping the cleanup debt
func setPendingCleanup(ctx context.Context, ex secretExecer) error {
	_, err := ex.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, '1', ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		pendingCleanupConfigKey, time.Now().UTC().UnixMilli())
	if err != nil {
		return fmt.Errorf("store: mark secrets cleanup pending: %w", err)
	}
	return nil
}

// pendingCleanup reports whether an earlier migration committed its rows
// but crashed before the post-commit cleanup could run, reading the config
// table created by Migrate; on an unmigrated database it fails closed with a
// missing-table error instead of pretending no cleanup is owed
func pendingCleanupPending(ctx context.Context, q secretQuerier) (bool, error) {
	var value string
	err := q.QueryRowContext(ctx, "SELECT value FROM config WHERE key = ?", pendingCleanupConfigKey).Scan(&value)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("store: read secrets cleanup marker: %w", err)
	}
	return value != "" && value != "0", nil
}

// clearPendingCleanup removes the marker after the cleanup it owed has
// completed, because leaving it behind would make every later startup pay
// for a VACUUM nothing still needs
func (s *Store) clearPendingCleanup(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, "DELETE FROM config WHERE key = ?", pendingCleanupConfigKey); err != nil {
		return fmt.Errorf("store: clear secrets cleanup marker: %w", err)
	}
	return nil
}

// runPendingCleanup performs the owed post-migration cleanup and only then
// clears its marker, because clearing first would lose the debt on a crash
// between the clear and the VACUUM
func (s *Store) runPendingCleanup(ctx context.Context) error {
	if err := s.cleanupAfterSecretsMigration(ctx); err != nil {
		return err
	}
	return s.clearPendingCleanup(ctx)
}

// purposeForSecret maps a row to its purpose subkey, because deriving
// independent subkeys per kind keeps one kind's leak from exposing another
// Only the gateway row id itself earns the gateway purpose, because a
// stray row carrying the gateway_key kind is an ordinary secret that must
// be sealed like any other rather than trusted as a hash payload
func purposeForSecret(id, kind string) secretcrypto.Purpose {
	switch {
	case id == gatewayKeysSecretID:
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
// the gateway HMAC payload verbatim because those rows predate sealing or
// hold a one-way hash that must never be treated as ciphertext
// The verbatim gateway bypass applies only to the exact gateway row, since
// any other row carrying the gateway_key kind is an ordinary secret whose
// plaintext must never be trusted as already hashed
func (s *Store) openSecretRow(r rawSecretRow) (string, error) {
	if isGatewayHashRow(r) {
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

// writeSecret seals plaintext and upserts the row, or stores the gateway
// row's HMAC payload verbatim because a hash must not be sealed as a
// credential
// The verbatim path is limited to the gateway row id itself, because any
// other id carrying the gateway_key kind would otherwise park a plaintext
// credential in a row migration skips forever
func (s *Store) writeSecret(ctx context.Context, id, kind, data string, updatedAt int64) error {
	if kind == gatewayKeyKind {
		if id != gatewayKeysSecretID {
			return fmt.Errorf("store: secret %q: gateway_key kind is only allowed for %q", id, gatewayKeysSecretID)
		}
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

// writeSecretRows re-seals the rows named by rows under the current key
// version in one transaction, preserving each stored row's kind and
// updated_at because a migration rewrite must not look like a caller write
// Each row is re-read inside the transaction rather than trusting the
// caller's snapshot, because a concurrent SetSecret landing between the
// snapshot and this rewrite would otherwise be overwritten by the stale
// plaintext the snapshot carried
// The pending-cleanup marker is set in the same transaction before commit
// and the VACUUM cleanup runs right after, so a lazy migration cannot leave
// retired plaintext in the file with no debt recorded for the next startup
func (s *Store) writeSecretRows(ctx context.Context, rows []rawSecretRow) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("store: begin secret migration: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	changed := 0
	for _, hint := range rows {
		if hint.ID == gatewayKeysSecretID {
			continue
		}
		r, found, err := readRawSecretFrom(ctx, tx, hint.ID)
		if err != nil {
			return err
		}
		if !found {
			continue
		}
		plain, err := s.openSecretRow(r)
		if err != nil {
			return err
		}
		env, err := s.sealSecret(r.ID, r.Kind, plain)
		if err != nil {
			return fmt.Errorf("store: reseal secret %q: %w", r.ID, err)
		}
		if err := execUpsertSecret(ctx, tx, rawSecretRow{
			ID: r.ID, Kind: r.Kind, Data: base64.StdEncoding.EncodeToString(env.Ciphertext),
			UpdatedAt: r.UpdatedAt, EncVersion: secretEncVersion, KeyVersion: env.KeyVersion,
			Nonce: env.Nonce, WrappedDEK: env.WrappedDEK, DEKNonce: env.DEKNonce,
		}); err != nil {
			return err
		}
		changed++
	}
	if changed > 0 {
		if err := setPendingCleanup(ctx, tx); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("store: commit secret migration: %w", err)
	}
	if changed > 0 {
		if err := s.runPendingCleanup(ctx); err != nil {
			return err
		}
	}
	return nil
}

// lazyMigrateSecretRow seals one legacy plaintext row on read and reports
// the envelope state to surface afterwards, because GetSecret and
// ListSecrets must heal rows identically or the same row would read as
// migrated through one face and legacy through the other
// A row that cannot be sealed yet, such as a kind carrying the AAD
// separator, fails open for the read: the plaintext is still returned with
// its legacy envelope state and a warning naming the secret, because the
// seal retry on the next read is what lets the row heal itself once its
// data is repaired instead of wedging every read behind one bad row
func (s *Store) lazyMigrateSecretRow(ctx context.Context, raw rawSecretRow) (int, int) {
	encVersion := raw.EncVersion
	keyVersion := raw.KeyVersion
	if raw.EncVersion == 0 && raw.ID != gatewayKeysSecretID {
		if merr := s.writeSecretRows(ctx, []rawSecretRow{raw}); merr == nil {
			encVersion = secretEncVersion
			if s.keyring != nil {
				keyVersion = s.keyring.CurrentVersion()
			}
		} else {
			slog.Warn("store: lazy secret migration failed", "secret_id", raw.ID, "error", merr.Error())
		}
	}
	return encVersion, keyVersion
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
// Rows are read through the transaction itself rather than before BEGIN,
// because a pre-transaction snapshot could be overtaken by a concurrent
// SetSecret whose newer value the rewrite would then overwrite
// The pending-cleanup marker is written in the same transaction before
// commit when any row changed, and after commit the WAL is checkpointed
// away and the file rebuilt with VACUUM because retired plaintext pages
// would otherwise survive in free pages long after the rows changed
// A pending marker left by an interrupted earlier run forces the same
// cleanup on this run even when no row changes this time, because changed
// rows are exactly what an interrupted run no longer has left to offer
// Migrate must precede this call because it creates the secrets and config
// tables and the encryption columns; on an unmigrated bare database this
// fails closed with a missing-table error rather than claiming success with
// an unrecorded cleanup debt
func (s *Store) ReencryptSecrets(ctx context.Context) (int, error) {
	if err := s.requireKeyring(); err != nil {
		return 0, err
	}
	current := s.keyring.CurrentVersion()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("store: begin secrets re-encryption: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	rows, err := readAllRawSecretsFrom(ctx, tx)
	if err != nil {
		return 0, err
	}
	pendingBefore, err := pendingCleanupPending(ctx, tx)
	if err != nil {
		return 0, err
	}
	changed := 0
	for _, r := range rows {
		if r.ID == gatewayKeysSecretID {
			plain := r.Data
			if !isGatewayHashRow(r) {
				var err error
				plain, err = s.openSecretRow(r)
				if err != nil {
					return 0, err
				}
			}
			rawValues := decodeGatewayKeyValues(plain)
			values := usableGatewayKeyValues(plain)
			hashes := make(map[string]string, len(values))
			rewritten := len(rawValues) != len(values)
			for name, value := range values {
				if strings.HasPrefix(value, secretcrypto.GatewayKeyHashPrefix) {
					// A prefix claiming a hash but carrying a malformed
					// payload is rejected rather than re-hashed into a
					// credential that verifies against the corrupt mark
					if secretcrypto.IsGatewayKeyHash(value) {
						hashes[name] = value
					} else {
						rewritten = true
					}
					continue
				}
				h := s.keyring.HashGatewayKey(value)
				if h == "" {
					return 0, fmt.Errorf("store: hash legacy gateway key %q failed", name)
				}
				hashes[name] = h
				rewritten = true
			}
			// An already-normalized hash row needs no rewrite; a row still
			// carrying plaintext, malformed, or unnamed values must be
			// converted so no plaintext credential stays at rest
			if isGatewayHashRow(r) && !rewritten && r.KeyVersion == current {
				continue
			}
			data, err := json.Marshal(gatewayKeyPayload{Keys: hashes})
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
			return 0, fmt.Errorf("store: reseal secret %q: %w", r.ID, err)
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
	if changed > 0 {
		if err := setPendingCleanup(ctx, tx); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("store: commit secrets re-encryption: %w", err)
	}
	if changed > 0 || pendingBefore {
		if err := s.runPendingCleanup(ctx); err != nil {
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
// payload with explicit shapes for every historical spelling, because a
// parse miss that falls back to treating the raw payload as a credential
// would hash garbage into a working key nobody should be able to present
// An empty payload, an empty JSON object, an empty keys map, and any
// unparseable JSON-looking value all decode to no values, which both the
// verifier and the migration treat as no credential rather than an error
// Only a bare non-JSON string keeps the legacy single-key tolerance,
// because rows written outside the JSON shape hold that one value whole;
// bare JSON scalars such as null, true, and 123 are malformed payloads
// rather than credentials and decode to no values
func decodeGatewayKeyValues(data string) map[string]string {
	trimmed := strings.TrimSpace(data)
	if trimmed == "" {
		return map[string]string{}
	}
	if strings.HasPrefix(trimmed, "{") {
		var p gatewayKeyPayload
		if err := json.Unmarshal([]byte(trimmed), &p); err != nil {
			return map[string]string{}
		}
		if p.Keys == nil {
			return map[string]string{}
		}
		return p.Keys
	}
	if strings.HasPrefix(trimmed, "\"") {
		var single string
		if err := json.Unmarshal([]byte(trimmed), &single); err != nil || strings.TrimSpace(single) == "" {
			return map[string]string{}
		}
		return map[string]string{"default": single}
	}
	if strings.HasPrefix(trimmed, "[") {
		return map[string]string{}
	}
	// Any remaining valid JSON literal (null, true, false, a number) is a
	// malformed value rather than a legacy key: hashing it would mint a
	// working credential out of garbage
	var scalar any
	if json.Unmarshal([]byte(trimmed), &scalar) == nil {
		return map[string]string{}
	}
	return map[string]string{"default": data}
}

// usableGatewayKeyValues filters out entries whose name or value is blank,
// because an unnamed entry cannot address a credential and honoring it on
// the verify or inspection faces would disagree with migration dropping it
func usableGatewayKeyValues(data string) map[string]string {
	values := decodeGatewayKeyValues(data)
	out := make(map[string]string, len(values))
	for name, value := range values {
		if strings.TrimSpace(name) == "" || strings.TrimSpace(value) == "" {
			continue
		}
		out[name] = value
	}
	return out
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
	for _, value := range usableGatewayKeyValues(plain) {
		if strings.HasPrefix(value, secretcrypto.GatewayKeyHashPrefix) {
			if secretcrypto.IsGatewayKeyHash(value) && s.keyring != nil && s.keyring.VerifyGatewayKey(candidate, value) {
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
	values := usableGatewayKeyValues(plain)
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
