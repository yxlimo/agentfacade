// Host primitives installed into every plugin runtime (plan §4). The
// single global is `host`:
//
//	host.oauth.pkce() / discoverProtectedResource(opts) / ... -> Promise<...>
//	host.store.account.get/set/list/delete(key, ...)     -> Promise<json|null|keys|bool>
//	host.store.plugin.get/set/list/delete(key, ...)      -> Promise<json|null|keys|bool>
//	host.store.secrets.get/set/delete(key, value?, kind?) -> Promise<json|null|bool>
//	host.config.get(key)                                 -> json|null
//	host.log.info/warn/error/debug(msg, ...fields)
//	host.now() -> epoch ms; host.uuid() -> string
//	host.sleep(ms) -> Promise<void> (bounded by the current hook call deadline)
//
// host.oauth is the OAuth surface (see oauthapi.go): the protocol work is done by
// the OAuth SDKs in internal/oauth, and every request obeys the same allowlist
// and SSRF rules as the global fetch transport below.
//
// Outbound HTTP is the standard global fetch (moejs webapi on the event
// loop), routed through the host's controlled transport: every request
// and redirect hop passes the allowlist/SSRF checks, declared auth
// secrets are injected host-side, and injected secrets are scrubbed back
// out of whatever returns to plugin code. There is no host.http.fetch
// wrapper returning {status, headers, body} anymore.
// store is promise-returning; the IO runs on the JS goroutine and the
// promise is settled before the host function returns (moejs v0.1.1
// settlers are bound to the runtime's goroutine — see the note on
// promise()). A get of a missing key resolves null; a set resolves the
// value written (for the updater form, the value the updater returned).
//
// The store namespaces are bound by the host per call (callHolder):
// account.* scopes to the current call's account (empty account falls
// to the plugin-level '0' slot in the store), plugin.* scopes to the
// plugin itself, and secrets.* addresses the secrets table by key
// alone — no key shape is inspected and nothing is mirrored between
// namespaces. A plugin can never name another account. Calls made
// outside a host Call (top level) fail store/config.
package pluginrt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/MoeForge/moejs"
	"github.com/google/uuid"
)

// Limits for host.http.fetch (plan §4: size/timeout caps on the host).
const (
	maxFetchBody    = 8 << 20 // 8 MiB response body
	maxFetchReqBody = 8 << 20 // 8 MiB request body
	maxRedirects    = 10
)

// callHolder is the per-runtime Go state behind the `host` global.
// ctx/accountID are written by the goroutine that checked the runtime
// out, before calling into JS, and cleared when it returns; the JS
// goroutine (the same goroutine, inside Call) reads them. The async
// workers capture their own copies at dispatch time.
type callHolder struct {
	host      *Host
	entry     *entry
	rt        *moejs.Runtime
	ctx       context.Context
	accountID string
	platform  *PlatformContext
	// scrubForms is the per-call secret snapshot the controlled fetch
	// transport scrubs with: resolved auth secret values plus their
	// URL-escaped spellings (and prefixed injection forms), longest
	// first. It is bound at call start and cleared with the rest of the
	// per-call state, so one call's secrets never filter another's
	// traffic on a pooled runtime.
	scrubForms []string
	scrubMax   int
	// updaterDepth is non-zero while a JS updater runs inside a store
	// transaction on this holder: host.store calls made from inside the
	// updater must fail fast instead of deadlocking on the transaction
	// connection, and the depth is restored even when the updater throws
	updaterDepth int
}

func (c *callHolder) pluginID() string { return c.entry.plugin.Manifest.ID }

// allowedHosts resolves the fetch allowlist for the current call: a
// bound platform's hosts win when it declares any, otherwise the whole
// manifest union applies.
func (c *callHolder) allowedHosts() []string {
	if c.platform != nil && len(c.platform.AllowedHosts) > 0 {
		return c.platform.AllowedHosts
	}
	return c.entry.plugin.Manifest.AllowedHostList()
}
func (c *callHolder) callCtx() context.Context {
	if c.ctx != nil {
		return c.ctx
	}
	return context.Background()
}

// bindCall installs one call's context/account/platform plus the fetch
// scrub snapshot on this holder. The snapshot widens the resolved auth
// secrets with their prefixed injection forms and URL-escaped spellings:
// an upstream that echoes back the exact header or query value it
// received (prefix or escaping included) must not re-enter plugin code.
func (c *callHolder) bindCall(ctx context.Context, cc CallContext, h *Host) {
	c.ctx = ctx
	c.accountID = accountIDOf(cc)
	c.platform = cc.Platform
	c.scrubForms = nil
	c.scrubMax = 0
	if h == nil || c.entry == nil {
		return
	}
	m := c.entry.plugin.Manifest
	secrets := c.authSecretValues(ctx, m)
	if len(secrets) == 0 {
		return
	}
	seen := map[string]bool{}
	add := func(s string) {
		if s == "" || seen[s] {
			return
		}
		seen[s] = true
		c.scrubForms = append(c.scrubForms, s)
		if len(s) > c.scrubMax {
			c.scrubMax = len(s)
		}
	}
	for _, secret := range secrets {
		add(secret)
		add(url.QueryEscape(secret))
		add(url.PathEscape(secret))
	}
	for _, rule := range m.Auth {
		if secret, ok := secrets[rule.Field]; ok && secret != "" && rule.Prefix != "" {
			prefixed := rule.Prefix + secret
			add(prefixed)
			add(url.QueryEscape(prefixed))
			add(url.PathEscape(prefixed))
		}
	}
	sort.Slice(c.scrubForms, func(i, j int) bool { return len(c.scrubForms[i]) > len(c.scrubForms[j]) })
}

// clearCall drops every per-call binding so the next checkout starts
// clean; the scrub snapshot goes with them.
func (c *callHolder) clearCall() {
	c.ctx = nil
	c.accountID = ""
	c.platform = nil
	c.scrubForms = nil
	c.scrubMax = 0
	c.updaterDepth = 0
}

// now returns the host clock: HostOptions.Now when injected, else wall clock.
func (h *Host) now() time.Time {
	if h.opts.Now != nil {
		return h.opts.Now()
	}
	return time.Now()
}

// hostObject builds the `host` global value for this runtime.
func (h *Host) hostObject(c *callHolder) map[string]any {
	nf := func(name string, fn moejs.NativeFunc) moejs.NativeFunc { return fn }
	_ = nf
	return map[string]any{
		// OAuth flows call the SDKs' own HTTP; the client behind them applies
		// the same allowlist/SSRF rules as the global fetch transport (see oauthaccess.go).
		"oauth": c.oauthObject(),
		// host.platform() answers the platform row this call is bound
		// to, or null outside a platform-bound call.
		"platform": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
			if c.platform == nil {
				return moejs.Null(), nil
			}
			return c.rt.FromGo(map[string]any{
				"platformId":   c.platform.PlatformID,
				"kind":         c.platform.Kind,
				"label":        c.platform.Label,
				"baseUrl":      c.platform.BaseURL,
				"allowedHosts": append([]string(nil), c.platform.AllowedHosts...),
			})
		}),
		"store": map[string]any{
			"account": map[string]any{
				"get": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeGet(r, args, c.accountID)
				}),
				"set": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeSet(r, args, c.accountID)
				}),
				"list": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeList(r, args, c.accountID)
				}),
				"delete": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeDelete(r, args, c.accountID)
				}),
			},
			"plugin": map[string]any{
				"get": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeGet(r, args, "")
				}),
				"set": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeSet(r, args, "")
				}),
				"list": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeList(r, args, "")
				}),
				"delete": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.storeDelete(r, args, "")
				}),
			},
			"secrets": map[string]any{
				"get": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.secretGet(r, args)
				}),
				"set": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.secretSet(r, args)
				}),
				"delete": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
					return c.secretDelete(r, args)
				}),
			},
		},
		"config": map[string]any{
			"get": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				return c.configGet(r, args)
			}),
		},
		"crypto": map[string]any{
			"encryptSecret": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				p, t := moejs.Arg(args, 0), moejs.Arg(args, 1)
				if !p.IsString() || !t.IsString() {
					return moejs.Null(), errors.New("host.crypto.encryptSecret: pem and plaintext strings required")
				}
				out, err := cryptoEncryptSecret(p.AsString().GoString(), t.AsString().GoString())
				if err != nil {
					return moejs.Null(), err
				}
				return moejs.String(out), nil
			}),
			"aes128CbcEncrypt": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				k, iv, pt := moejs.Arg(args, 0), moejs.Arg(args, 1), moejs.Arg(args, 2)
				if !k.IsString() || !iv.IsString() || !pt.IsString() {
					return moejs.Null(), errors.New("host.crypto.aes128CbcEncrypt: key, iv and plaintext strings required")
				}
				out, err := cryptoAES128CBCEncrypt(k.AsString().GoString(), iv.AsString().GoString(), pt.AsString().GoString())
				if err != nil {
					return moejs.Null(), err
				}
				return moejs.String(out), nil
			}),
			"sha256": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				t := moejs.Arg(args, 0)
				if !t.IsString() {
					return moejs.Null(), errors.New("host.crypto.sha256: text string required")
				}
				return moejs.String(cryptoSHA256(t.AsString().GoString())), nil
			}),
			"hmacSha256": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				decode := func(v moejs.Value) ([]byte, bool) {
					if v.IsString() {
						return []byte(v.AsString().GoString()), true
					}
					if !v.IsObject() {
						return nil, false
					}
					switch b := r.ToGo(v).(type) {
					case []byte:
						return b, true
					case []any:
						out := make([]byte, len(b))
						for i, e := range b {
							n, ok := e.(int64)
							if !ok || n < 0 || n > 255 {
								return nil, false
							}
							out[i] = byte(n)
						}
						return out, true
					}
					return nil, false
				}
				k, kok := decode(moejs.Arg(args, 0))
				t, tok := decode(moejs.Arg(args, 1))
				if !kok || !tok {
					return moejs.Null(), errors.New("host.crypto.hmacSha256: key and text strings or byte arrays required")
				}
				return moejs.String(cryptoHMACSHA256(k, t)), nil
			}),
			"randomBytes": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				nArg := moejs.Arg(args, 0)
				if !nArg.IsNumber() {
					return moejs.Null(), errors.New("host.crypto.randomBytes: byte count number required")
				}
				out, err := cryptoRandomBytes(int(nArg.AsNumber()))
				if err != nil {
					return moejs.Null(), err
				}
				return moejs.String(out), nil
			}),
		},
		"log": map[string]any{
			"debug": c.logFn("debug"),
			"info":  c.logFn("info"),
			"warn":  c.logFn("warn"),
			"error": c.logFn("error"),
		},
		"now": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
			return moejs.Int(h.now().UnixMilli()), nil
		}),
		"sleep": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
			return c.sleep(r, args)
		}),
		"uuid": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
			id, err := newUUID()
			if err != nil {
				return moejs.Null(), err
			}
			return moejs.String(id), nil
		}),
	}
}

// promise runs work and settles a fresh promise with its result before
// returning it. Work runs synchronously on the JS goroutine: moejs
// v0.1.1's NewPromise settlers must be called from the goroutine that
// uses the runtime, so off-thread settling is not available; the work
// is bounded by the call deadline and the fetch/store timeouts. This
// matches plan §4's "synchronous semantics via host promise".
func (c *callHolder) promise(r *moejs.Realm, work func() (moejs.Value, error)) (moejs.Value, error) {
	p, resolve, reject := c.rt.NewPromise()
	v, err := work()
	if err != nil {
		if serr := reject(c.thrown(err)); serr != nil {
			return moejs.Null(), serr
		}
	} else {
		if serr := resolve(v); serr != nil {
			return moejs.Null(), serr
		}
	}
	return p, nil
}

// thrown maps a Go error to the JS value a host function would throw.
func (c *callHolder) thrown(err error) moejs.Value {
	if v, ok := c.rt.ThrownValue(err); ok {
		return v
	}
	return moejs.String(err.Error())
}

// --- host.sleep ---

// sleep implements host.sleep(ms) -> Promise<void>. It validates the
// single argument (non-negative finite number), rejects requests that
// exceed the current hook call's remaining time limit, waits with a
// single Go timer, and rejects if the call context is canceled or its
// deadline fires first. No global setTimeout/setInterval is installed:
// host.sleep is the only wait primitive plugins get.
func (c *callHolder) sleep(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if len(args) == 0 {
			return moejs.Null(), errors.New("host.sleep: ms must be a non-negative finite number (got missing argument)")
		}
		if len(args) > 1 {
			return moejs.Null(), fmt.Errorf("host.sleep: expected exactly one ms argument (got %d)", len(args))
		}
		a := args[0]
		if !a.IsNumber() {
			return moejs.Null(), errors.New("host.sleep: ms must be a non-negative finite number (got non-number)")
		}
		ms := a.AsNumber()
		switch {
		case math.IsNaN(ms):
			return moejs.Null(), errors.New("host.sleep: ms must be a non-negative finite number (got NaN)")
		case math.IsInf(ms, 0):
			return moejs.Null(), errors.New("host.sleep: ms must be a non-negative finite number (got Infinity)")
		case ms < 0:
			return moejs.Null(), errors.New("host.sleep: ms must be a non-negative finite number (got negative)")
		}
		ctx := c.callCtx()
		limit := c.host.callTimeout()
		if dl, ok := ctx.Deadline(); ok {
			if rem := time.Until(dl); rem > 0 {
				limit = rem
			} else {
				limit = 0
			}
		}
		if limit <= 0 || ms > float64(limit)/float64(time.Millisecond) {
			return moejs.Null(), fmt.Errorf("host.sleep: requested %vms exceeds call time limit (超出调用时限，剩余 %dms)", ms, limit.Milliseconds())
		}
		if ms == 0 {
			if err := ctx.Err(); err != nil {
				return moejs.Null(), fmt.Errorf("host.sleep: wait aborted (等待被取消或超出调用时限): %w", err)
			}
			return moejs.Undefined(), nil
		}
		// Guard the float->Duration conversion against overflow after the
		// limit check above.
		d := time.Duration(ms * float64(time.Millisecond))
		if d <= 0 {
			return moejs.Null(), fmt.Errorf("host.sleep: requested %vms exceeds call time limit (超出调用时限)", ms)
		}
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case <-timer.C:
			return moejs.Undefined(), nil
		case <-ctx.Done():
			err := ctx.Err()
			// Poison the runtime deterministically: the caller's AfterFunc
			// also calls Interrupt on deadline, but racing it here ensures
			// an interrupted sleep is never returned to the pool.
			c.rt.Interrupt(err)
			return moejs.Null(), fmt.Errorf("host.sleep: wait aborted (等待被取消或超出调用时限): %w", err)
		}
	})
}

// --- controlled fetch transport ---

// controlledTransport is the host side of the plugin's global fetch: the
// last mile before the wire. It scrubs injected secrets back out of
// everything that returns toward plugin code — response headers, the
// response body stream, and transport error text — using the snapshot
// bound for the current call. Plugins without configured auth secrets
// pass through untouched, streamed byte for byte.
type controlledTransport struct {
	host   *Host
	holder *callHolder
}

func (t *controlledTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.host.client.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		// Context failures keep their identity so callers can still
		// classify cancellation; other errors cross into JS as the
		// fetch rejection cause, so they take the same scrubbing as
		// every other surface — a URL can carry an injected query
		// secret into the error text.
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return nil, err
		}
		if len(t.holder.scrubForms) > 0 {
			return nil, errors.New(t.holder.scrubText(err.Error()))
		}
		return nil, err
	}
	if len(t.holder.scrubForms) > 0 {
		for key, values := range resp.Header {
			for i := range values {
				// Location keeps following redirects inside the HTTP
				// client, so its replacement must stay a valid host
				// spelling: "[redacted]" would make the client fail
				// parsing the header and quote the original request
				// URL (which can carry a query-injected secret) in the
				// error instead. The Allow hook still refuses the
				// scrubbed host before anything is sent.
				if strings.EqualFold(key, "Location") {
					values[i] = t.holder.scrubTextAs(values[i], "redacted")
				} else {
					values[i] = t.holder.scrubText(values[i])
				}
			}
		}
		resp.Body = &scrubReadCloser{
			Reader: &scrubReader{inner: resp.Body, forms: t.holder.scrubForms, maxLen: t.holder.scrubMax},
			closer: resp.Body,
		}
	}
	return resp, nil
}

// allowFetch is the webapi Allow hook: it approves every fetch request
// (and every redirect hop) against the current call's allowlist and SSRF
// rules, then applies the manifest's auth injection host-side. It runs
// on the request goroutine, which is safe because the holder's per-call
// binding is stable for the whole call.
func (c *callHolder) allowFetch(req *http.Request) error {
	if req.URL == nil {
		return errors.New("fetch: request without url")
	}
	if err := c.host.checkURL("fetch", c.allowedHosts(), req.URL); err != nil {
		// checkURL quotes the refused host, and a redirect Location
		// can carry an injected credential into that host text.
		return errors.New(c.scrubText(err.Error()))
	}
	m := c.entry.plugin.Manifest
	// Auth injection is host-side only and only for hosts the manifest
	// allowlists: a request that merely passed checkURL through the
	// AllowInternal loopback exception must not carry credentials to a
	// host the plugin never declared.
	if !hostAllowed(c.allowedHosts(), req.URL.Hostname()) {
		return nil
	}
	secrets := c.authSecretValues(c.callCtx(), m)
	if len(secrets) == 0 {
		return nil
	}
	hasBodyRule := false
	for _, rule := range m.Auth {
		if rule.In == "body" {
			hasBodyRule = true
			break
		}
	}
	var body []byte
	readBody := false
	if hasBodyRule && req.Body != nil && req.Body != http.NoBody {
		data, err := io.ReadAll(io.LimitReader(req.Body, maxFetchReqBody+1))
		_ = req.Body.Close()
		if err != nil {
			return errors.New(c.scrubText(err.Error()))
		}
		if len(data) > maxFetchReqBody {
			return fmt.Errorf("fetch: request body too large (>%d bytes)", maxFetchReqBody)
		}
		body = data
		readBody = true
	}
	newBody := applyAuthInjection(m, req, body, secrets)
	if readBody {
		req.Body = io.NopCloser(bytes.NewReader(newBody))
		req.GetBody = func() (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(newBody)), nil
		}
		req.ContentLength = int64(len(newBody))
	}
	return nil
}

// scrubText replaces every snapshotted secret form in text.
func (c *callHolder) scrubText(s string) string {
	for _, form := range c.scrubForms {
		if form != "" {
			s = strings.ReplaceAll(s, form, "[redacted]")
		}
	}
	return s
}

// scrubTextAs is scrubText with a caller-chosen replacement (the
// transport's Location handling needs a host-safe spelling).
func (c *callHolder) scrubTextAs(s, replacement string) string {
	for _, form := range c.scrubForms {
		if form != "" {
			s = strings.ReplaceAll(s, form, replacement)
		}
	}
	return s
}

// scrubReadCloser pairs a scrubReader with the body it wraps so Close
// still reaches the wire body.
type scrubReadCloser struct {
	io.Reader
	closer io.Closer
}

func (s *scrubReadCloser) Close() error { return s.closer.Close() }

// scrubReader scrubs secret forms out of a streamed body without
// buffering it whole: it holds back a tail of maxLen-1 unscrubbed bytes
// so a secret split across chunk boundaries is still caught whole in
// the next round, and emits only the safely-scrubbed prefix. The first
// chunk therefore still arrives as soon as it clears one secret length.
type scrubReader struct {
	inner    io.Reader
	forms    []string
	maxLen   int
	buf      []byte
	pending  []byte
	innerErr error
}

func (r *scrubReader) Read(p []byte) (int, error) {
	for len(r.pending) == 0 {
		if r.innerErr != nil {
			if len(r.buf) == 0 {
				return 0, r.innerErr
			}
			out, _ := scrubWithCut(r.buf, r.forms, len(r.buf))
			r.pending = out
			r.buf = nil
			break
		}
		tmp := make([]byte, 32<<10)
		n, err := r.inner.Read(tmp)
		if n > 0 {
			r.buf = append(r.buf, tmp[:n]...)
		}
		if err != nil {
			r.innerErr = err
			continue
		}
		if len(r.buf) <= r.maxLen {
			continue
		}
		cut := len(r.buf) - (r.maxLen - 1)
		out, consumed := scrubWithCut(r.buf, r.forms, cut)
		r.pending = out
		r.buf = r.buf[consumed:]
	}
	n := copy(p, r.pending)
	r.pending = r.pending[n:]
	return n, nil
}

// scrubWithCut scrubs buf up to raw offset cutRaw (a secret starting
// before the cut is guaranteed whole inside buf when the caller keeps a
// maxLen-1 holdback) and reports how many raw bytes it consumed.
func scrubWithCut(buf []byte, forms []string, cutRaw int) (out []byte, consumed int) {
	for consumed < cutRaw && consumed < len(buf) {
		matched := ""
		for _, form := range forms {
			if form != "" && len(buf)-consumed >= len(form) && string(buf[consumed:consumed+len(form)]) == form {
				matched = form
				break
			}
		}
		if matched != "" {
			out = append(out, "[redacted]"...)
			consumed += len(matched)
		} else {
			out = append(out, buf[consumed])
			consumed++
		}
	}
	return out, consumed
}

// authSecretValues resolves the configured value of every distinct auth
// field once per fetch. The values stay on the host goroutine: they are
// injected into the outbound request and scrubbed from anything that comes
// back, and never reach plugin code.
func (c *callHolder) authSecretValues(ctx context.Context, m Manifest) map[string]string {
	get := c.host.opts.ConfigGet
	if get == nil || len(m.Auth) == 0 {
		return nil
	}
	values := map[string]string{}
	for _, rule := range m.Auth {
		if _, done := values[rule.Field]; done {
			continue
		}
		raw, err := get(ctx, m.ID, rule.Field)
		if err != nil || len(raw) == 0 {
			continue
		}
		var decoded string
		if err := json.Unmarshal(raw, &decoded); err != nil {
			decoded = string(raw)
		}
		if decoded != "" {
			values[rule.Field] = decoded
		}
	}
	return values
}

// applyAuthInjection writes every declared auth rule into req in
// declaration order and returns the possibly rewritten body. It runs after
// the plugin's own headers are set, so a plugin-supplied value for the same
// header, query parameter or JSON field can never win over the host value.
// Body rules only apply to a JSON object body; any other body is untouched.
func applyAuthInjection(m Manifest, req *http.Request, body []byte, secrets map[string]string) []byte {
	var obj map[string]json.RawMessage
	objTried := false
	for _, rule := range m.Auth {
		secret, ok := secrets[rule.Field]
		if !ok || secret == "" {
			continue
		}
		value := rule.Prefix + secret
		switch rule.In {
		case "header":
			req.Header.Set(rule.Name, value)
		case "query":
			query := req.URL.Query()
			query.Set(rule.Name, value)
			req.URL.RawQuery = query.Encode()
		case "body":
			if !objTried {
				objTried = true
				if len(bytes.TrimSpace(body)) > 0 {
					var parsed map[string]json.RawMessage
					if err := json.Unmarshal(body, &parsed); err == nil && parsed != nil {
						obj = parsed
					}
				}
			}
			if obj == nil {
				continue
			}
			encoded, err := json.Marshal(value)
			if err != nil {
				continue
			}
			obj[rule.Name] = encoded
		}
	}
	if obj != nil {
		if encoded, err := json.Marshal(obj); err == nil {
			return encoded
		}
	}
	return body
}

// scrubSecretValues replaces every resolved secret value in text. Response
// bodies and transport errors can echo the injected credential back, and
// neither may cross into plugin code.
func scrubSecretValues(text string, secrets map[string]string) string {
	out := text
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		out = strings.ReplaceAll(out, secret, "[redacted]")
		// An upstream or a redirect Location can echo the credential back
		// URL-encoded (query injection encodes the value it received), so
		// the escaped spellings of the same secret are scrubbed too —
		// otherwise the encoded form crosses into plugin code untouched
		// even though it decodes straight back to the credential.
		if escaped := url.QueryEscape(secret); escaped != secret {
			out = strings.ReplaceAll(out, escaped, "[redacted]")
		}
		if escaped := url.PathEscape(secret); escaped != secret {
			out = strings.ReplaceAll(out, escaped, "[redacted]")
		}
	}
	return out
}

// fetchErrScrubbed is fetchErr with secret scrubbing on the message path.
// Context failures keep their identity so callers can still classify them.
func (c *callHolder) fetchErrScrubbed(err error, secrets map[string]string) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return err
	}
	return fmt.Errorf("host.http.fetch: %s", scrubSecretValues(err.Error(), secrets))
}

func headerMap(h http.Header) map[string]string {
	out := make(map[string]string, len(h))
	for k, vs := range h {
		out[strings.ToLower(k)] = strings.Join(vs, ", ")
	}
	return out
}

// headerMapScrubbed is headerMap with secret scrubbing on every value:
// response headers cross into plugin code exactly like the body does, and
// an upstream echoing the injected credential in a header must meet the
// same redaction instead of bypassing it through the headers field.
func headerMapScrubbed(h http.Header, secrets map[string]string) map[string]string {
	out := headerMap(h)
	for key, value := range out {
		out[key] = scrubSecretValues(value, secrets)
	}
	return out
}

func isRedirect(code int) bool {
	switch code {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return true
	}
	return false
}

func (c *callHolder) fetchErr(err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return err
	}
	return fmt.Errorf("host.http.fetch: %w", err)
}

// checkURL enforces the SSRF discipline shared by host.http.fetch and
// host.oauth: https (http only for allowlisted localhost when internal is on),
// host in AllowedHosts (empty = deny all), literal IPs and resolved addresses
// private/loopback/link-local denied unless AllowInternal. op prefixes the
// message so a plugin can tell which host primitive refused the URL.
func (h *Host) checkURL(op string, allowedHosts []string, u *url.URL) error {
	if u.Scheme != "https" && u.Scheme != "http" {
		return fmt.Errorf("%s: scheme %q refused", op, u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("%s: missing host", op)
	}
	ip := net.ParseIP(host)
	// AllowInternal (dev/smoke) admits loopback/private targets even when
	// they are not in the manifest allowlist: the switch exists precisely
	// so local fake upstreams can stand in for vendor hosts. Non-local
	// hosts still require the manifest allowlist.
	local := isLoopbackName(host) || (ip != nil && isNonPublicIP(ip))
	if !hostAllowed(allowedHosts, host) && !(h.opts.AllowInternal && local) {
		return fmt.Errorf("%s: host %q not in manifest allowedHosts", op, host)
	}
	if ip != nil {
		if !h.opts.AllowInternal && isNonPublicIP(ip) {
			return fmt.Errorf("%s: %s is a non-public address", op, host)
		}
		return nil
	}
	if !h.opts.AllowInternal {
		if isLoopbackName(host) {
			return fmt.Errorf("%s: %s is loopback", op, host)
		}
		// Resolve and check every answer; a DNS answer that points
		// inward is refused even though the name is allowlisted.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err == nil && len(addrs) > 0 {
			for _, a := range addrs {
				if isNonPublicIP(a.IP) {
					return fmt.Errorf("%s: %s resolves to non-public address %s", op, host, a.IP)
				}
			}
		}
	}
	if u.Scheme == "http" && !h.opts.AllowInternal {
		return fmt.Errorf("%s: plain http refused (https required)", op)
	}
	return nil
}

func hostAllowed(list []string, host string) bool {
	host = strings.ToLower(host)
	for _, pat := range list {
		p := strings.ToLower(strings.TrimSpace(pat))
		if p == "" {
			continue
		}
		if p == "*" || p == host {
			return true
		}
		if strings.HasPrefix(p, "*.") {
			suffix := p[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return true
			}
		}
	}
	return false
}

func isLoopbackName(host string) bool {
	h := strings.ToLower(host)
	return h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || strings.HasSuffix(h, ".internal")
}

func isNonPublicIP(ip net.IP) bool {
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified()
}

// --- host.store ---

func (c *callHolder) storeGet(r *moejs.Realm, args []moejs.Value, accountID string) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v, err := c.store().Get(c.callCtx(), c.pluginID(), accountID, key)
		if err != nil {
			return moejs.Null(), err
		}
		if len(v) == 0 {
			return moejs.Null(), nil
		}
		return c.rt.ParseJSON(v)
	})
}

// storeSet implements set(key, value) and set(key, updater) for the
// account/plugin namespaces: a function second argument is handed to
// the store as its in-transaction updater, anything else stores whole
func (c *callHolder) storeSet(r *moejs.Realm, args []moejs.Value, accountID string) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v := moejs.Arg(args, 1)
		var raw json.RawMessage
		var updater func(current json.RawMessage) (json.RawMessage, error)
		if v.IsObject() && v.AsObject().IsCallable() {
			updater = c.storeUpdater(v)
		} else {
			b, err := c.rt.AppendJSON(nil, v)
			if err != nil {
				return moejs.Null(), fmt.Errorf("host.store: value is not JSON: %w", err)
			}
			raw = b
		}
		next, err := c.store().Set(c.callCtx(), c.pluginID(), accountID, key, raw, updater)
		if err != nil {
			return moejs.Null(), err
		}
		if len(next) == 0 {
			next = json.RawMessage("null")
		}
		return c.rt.ParseJSON(next)
	})
}

func (c *callHolder) storeList(r *moejs.Realm, args []moejs.Value, accountID string) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		prefix := ""
		if a := moejs.Arg(args, 0); a.IsString() {
			prefix = a.AsString().GoString()
		} else if len(args) > 0 && !a.IsUndefined() {
			return moejs.Null(), errors.New("host.store: list prefix must be a string")
		}
		keys, err := c.store().List(c.callCtx(), c.pluginID(), accountID, prefix)
		if err != nil {
			return moejs.Null(), err
		}
		if keys == nil {
			keys = []string{}
		}
		return c.rt.FromGo(keys)
	})
}

func (c *callHolder) storeDelete(r *moejs.Realm, args []moejs.Value, accountID string) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		deleted, err := c.store().Delete(c.callCtx(), c.pluginID(), accountID, key)
		if err != nil {
			return moejs.Null(), err
		}
		return moejs.Bool(deleted), nil
	})
}

// storeReentryErr reports whether this holder is currently running a JS
// updater inside a store transaction. The updater executes on the JS
// goroutine while the store holds its write transaction (the sole pooled
// connection in production), so any host.store call from inside it would
// wait forever for that same connection; failing fast turns the deadlock
// into an explicit rejection the plugin can handle
func (c *callHolder) storeReentryErr() error {
	if c.updaterDepth > 0 {
		return errors.New("host.store: re-entrant call from inside an updater is not allowed (updater runs inside the store transaction)")
	}
	return nil
}

// storeUpdater adapts a JS updater function to the store's
// read-modify-write callback. The callback must be synchronous: it is
// invoked through CallFunction inside the store transaction, so an
// async updater (which returns a Promise), a thrown error, or a
// non-JSON return fails the whole set and the store rolls back
func (c *callHolder) storeUpdater(fn moejs.Value) func(current json.RawMessage) (json.RawMessage, error) {
	return func(current json.RawMessage) (json.RawMessage, error) {
		c.updaterDepth++
		defer func() { c.updaterDepth-- }()
		cur := current
		if len(cur) == 0 {
			cur = json.RawMessage("null")
		}
		curVal, err := c.rt.ParseJSON(cur)
		if err != nil {
			return nil, fmt.Errorf("host.store: current value is not JSON: %w", err)
		}
		res, err := func() (result moejs.Value, err error) {
			// A panic crossing CallFunction must still unwind through the
			// depth restore above and surface as an updater error, not tear
			// down the host goroutine with the marker left set
			defer func() {
				if r := recover(); r != nil {
					err = fmt.Errorf("host.store: updater panicked: %v", r)
				}
			}()
			return c.rt.CallFunction(fn, moejs.Undefined(), curVal)
		}()
		if err != nil {
			return nil, err
		}
		if res.IsUndefined() {
			return nil, errors.New("host.store: updater must return a JSON value (got undefined)")
		}
		if isPromiseValue(c.rt, res) {
			return nil, errors.New("host.store: updater must be synchronous (got a Promise/thenable)")
		}
		raw, err := c.rt.AppendJSON(nil, res)
		if err != nil {
			return nil, fmt.Errorf("host.store: updater return value is not JSON: %w", err)
		}
		return raw, nil
	}
}

// isPromiseValue reports whether an updater result must be rejected as
// asynchronous. The moejs promise-state check runs first because it knows
// the runtime's own Promise objects regardless of how they were built; the
// fallback accepts any thenable, because awaiting a value only needs a
// callable then, so a custom thenable would be just as asynchronous as a
// native Promise. A throwing then getter rejects too, since its shape
// cannot be proven plain data. The constructor name is never consulted: a
// forged {constructor:{name:"Promise"}} without a callable then is plain
// data and must not be misrejected, while a real thenable with a different
// constructor must not slip through
func isPromiseValue(rt *moejs.Runtime, v moejs.Value) bool {
	if !v.IsObject() || v.IsNull() {
		return false
	}
	if _, _, isPromise := moejs.PromiseResult(v); isPromise {
		return true
	}
	thenVal, err := rt.Get(v, "then")
	if err != nil {
		return true
	}
	if !thenVal.IsObject() || !thenVal.AsObject().IsCallable() {
		return false
	}
	return true
}

func (c *callHolder) secretGet(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v, err := c.store().SecretGet(c.callCtx(), key)
		if err != nil {
			return moejs.Null(), err
		}
		if len(v) == 0 {
			return moejs.Null(), nil
		}
		return c.rt.ParseJSON(v)
	})
}

// secretSet implements secrets.set(key, value, kind?): the kind is
// whatever the plugin passes (default "secret"); the host never guesses
// a kind from the key shape and never touches plugin_store
func (c *callHolder) secretSet(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v := moejs.Arg(args, 1)
		b, err := c.rt.AppendJSON(nil, v)
		if err != nil {
			return moejs.Null(), fmt.Errorf("host.store.secrets.set: value is not JSON: %w", err)
		}
		kind := "secret"
		if k := moejs.Arg(args, 2); k.IsString() && k.AsString().GoString() != "" {
			kind = k.AsString().GoString()
		}
		next, err := c.store().SecretSet(c.callCtx(), key, kind, json.RawMessage(b))
		if err != nil {
			return moejs.Null(), err
		}
		if len(next) == 0 {
			next = json.RawMessage("null")
		}
		return c.rt.ParseJSON(next)
	})
}

func (c *callHolder) secretDelete(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		if err := c.storeReentryErr(); err != nil {
			return moejs.Null(), err
		}
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		deleted, err := c.store().SecretDelete(c.callCtx(), key)
		if err != nil {
			return moejs.Null(), err
		}
		return moejs.Bool(deleted), nil
	})
}

func (c *callHolder) store() StoreIface {
	if c.host.opts.Store == nil {
		// Disabled store: reads miss, writes throw via errStore below.
		return errStore{}
	}
	return c.host.opts.Store
}

type errStore struct{}

func (errStore) Get(_ context.Context, _, _, _ string) (json.RawMessage, error) {
	return nil, nil
}
func (errStore) Set(_ context.Context, _, _, _ string, _ json.RawMessage, _ func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	return nil, errors.New("host.store: no store configured on this host")
}
func (errStore) List(_ context.Context, _, _, _ string) ([]string, error) {
	return nil, nil
}
func (errStore) Delete(_ context.Context, _, _, _ string) (bool, error) {
	return false, nil
}
func (errStore) SecretGet(_ context.Context, _ string) (json.RawMessage, error) {
	return nil, nil
}
func (errStore) SecretSet(_ context.Context, _, _ string, _ json.RawMessage) (json.RawMessage, error) {
	return nil, errors.New("host.store: no store configured on this host")
}
func (errStore) SecretDelete(_ context.Context, _ string) (bool, error) {
	return false, nil
}

func storeKey(args []moejs.Value) (string, error) {
	a := moejs.Arg(args, 0)
	if !a.IsString() {
		return "", errors.New("host.store: key must be a string")
	}
	key := a.AsString().GoString()
	if key == "" {
		return "", errors.New("host.store: key must not be empty")
	}
	return key, nil
}

// --- host.config / host.log / now / uuid ---

func (c *callHolder) configGet(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	a := moejs.Arg(args, 0)
	if !a.IsString() {
		return moejs.Null(), nil
	}
	key := a.AsString().GoString()
	// Secret config values never cross into the plugin runtime: the host
	// injects them into outbound requests instead, so returning one here
	// would hand the credential to plugin code outright.
	if c.entry.plugin.Manifest.isSecretConfigKey(key) {
		return moejs.Null(), nil
	}
	if !c.configKeyReadableByPlugin(key) {
		return moejs.Null(), nil
	}
	get := c.host.opts.ConfigGet
	if get == nil {
		return moejs.Null(), nil
	}
	v, err := get(c.callCtx(), c.pluginID(), key)
	if err != nil || len(v) == 0 {
		return moejs.Null(), nil
	}
	jv, err := c.rt.ParseJSON(v)
	if err != nil {
		return moejs.Null(), nil
	}
	return jv, nil
}

// configKeyReadableByPlugin decides whether this plugin may read key
// through host.config.get. Only keys the manifest declares in configFields
// are config items: a declared non-secret field is readable, declared
// secrets and undeclared keys answer null. The host-wide secret registry
// still applies: a key any loaded plugin declares secret (or the host
// registers as a built-in gateway secret) answers null even when a plugin
// declares it itself.
func (c *callHolder) configKeyReadableByPlugin(key string) bool {
	m := c.entry.plugin.Manifest
	field, declared := m.declaredConfigField(key)
	if !declared || field.Secret {
		return false
	}
	if c.host.globalSecretConfigKeys()[key] {
		return false
	}
	return true
}

// hasCapability reports whether this plugin's normalized export set carries
// one capability. The entry snapshot is immutable after publication, so
// reading it needs no lock.
func (c *callHolder) hasCapability(cap Capability) bool {
	for _, have := range c.entry.caps {
		if have == cap {
			return true
		}
	}
	return false
}

func (c *callHolder) logFn(level string) moejs.NativeFunc {
	return func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
		msg := ""
		if a := moejs.Arg(args, 0); a.IsString() {
			msg = a.AsString().GoString()
		} else if !a.IsUndefined() {
			msg = a.String()
		}
		attrs := []any{"plugin", c.pluginID()}
		for i := 1; i < len(args); i++ {
			attrs = append(attrs, "arg"+strconv.Itoa(i), args[i].String())
		}
		ctx := c.callCtx()
		switch level {
		case "debug":
			c.host.logger.DebugContext(ctx, msg, attrs...)
		case "warn":
			c.host.logger.WarnContext(ctx, msg, attrs...)
		case "error":
			c.host.logger.ErrorContext(ctx, msg, attrs...)
		default:
			c.host.logger.InfoContext(ctx, msg, attrs...)
		}
		return moejs.Undefined(), nil
	}
}

// newUUID mints the value behind the host.uuid() primitive. Version 7
// (time-ordered) from the official github.com/google/uuid package: monotonic
// ids are what the panel and plugin state keys want, and the previous
// hand-rolled v4 spelling had a fallback that invented a "-"-joined
// nanosecond/second pair — not a UUID at all, silently handing plugins an
// unusable identifier. A generation failure is reported to the plugin now
// instead of degrading (uuid.NewV7 only fails when the entropy source
// does).
func newUUID() (string, error) {
	id, err := uuidV7()
	if err != nil {
		return "", fmt.Errorf("host.uuid: %w", err)
	}
	id[6] = (id[6] & 0x0f) | uuidV7VersionBits
	id[8] = (id[8] & 0x3f) | 0x80
	return id.String(), nil
}

// uuidV7 is the generator seam (uuid.NewV7); a test can replace it to
// exercise the failure branch.
var uuidV7 = uuid.NewV7

// uuidV7VersionBits is RFC 9562 §5.7's version nibble (0111) in byte 6,
// forced here too so the emitted string carries version 7 even if the seam
// is swapped for another generator.
const uuidV7VersionBits = 0x70
