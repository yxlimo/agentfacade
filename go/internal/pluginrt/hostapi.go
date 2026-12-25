// Host primitives installed into every plugin runtime (plan §4). The
// single global is `host`:
//
//	host.http.fetch(url, opts) -> Promise<{status, headers, body}>
//	host.oauth.pkce() / discoverProtectedResource(opts) / ... -> Promise<...>
//	host.store.get(key) / host.store.set(key, value)     -> Promise<json|null>
//	host.config.get(key)                                 -> json|null
//	host.log.info/warn/error/debug(msg, ...fields)
//	host.now() -> epoch ms; host.uuid() -> string
//	host.sleep(ms) -> Promise<void> (bounded by the current hook call deadline)
//
// host.oauth is the OAuth surface (see oauthapi.go): the protocol work is done by
// the OAuth SDKs in internal/oauth, and every request obeys the same allowlist
// and SSRF rules as host.http.fetch.
//
// http.fetch and store are promise-returning; the IO runs on the JS
// goroutine and the promise is settled before the host function returns
// (moejs v0.1.1 settlers are bound to the runtime's goroutine — see the
// note on promise()). store.get of a missing key resolves null;
// store.set resolves the value written.
//
// The account for store is bound by the host per call (callHolder): the
// JS surface takes only a key, so a plugin cannot address another
// account. Calls made outside a host Call (top level) fail store/config.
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
		"http": map[string]any{
			"fetch": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				return c.fetch(r, args)
			}),
		},
		// OAuth flows call the SDKs' own HTTP; the client behind them applies
		// the same allowlist/SSRF rules as host.http.fetch (see oauthaccess.go).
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
			"get": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				return c.storeGet(r, args)
			}),
			"set": moejs.NativeFunc(func(r *moejs.Realm, this moejs.Value, args []moejs.Value) (moejs.Value, error) {
				return c.storeSet(r, args)
			}),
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

// --- host.http.fetch ---

func (c *callHolder) fetch(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	rawURL := ""
	if a := moejs.Arg(args, 0); a.IsString() {
		rawURL = a.AsString().GoString()
	}
	if rawURL == "" {
		return moejs.Null(), errors.New("host.http.fetch: url required")
	}
	opts := fetchOpts{}
	if o := moejs.Arg(args, 1); o.IsObject() {
		opts = readFetchOpts(c.rt, o)
	}
	return c.promise(r, func() (moejs.Value, error) {
		return c.doFetch(c.callCtx(), c.entry.plugin.Manifest, rawURL, opts)
	})
}

type fetchOpts struct {
	method  string
	headers map[string]string
	body    []byte
	// manualRedirect stops doFetch at the first 3xx and returns that
	// response (status/headers/body) instead of following Location.
	manualRedirect bool
}

func readFetchOpts(rt *moejs.Runtime, o moejs.Value) fetchOpts {
	opts := fetchOpts{method: http.MethodGet, headers: map[string]string{}}
	if v, err := rt.Get(o, "method"); err == nil && v.IsString() {
		if m := strings.ToUpper(v.AsString().GoString()); m != "" {
			opts.method = m
		}
	}
	if v, err := rt.Get(o, "headers"); err == nil && v.IsObject() {
		opts.headers = readStringMap(rt, v)
	}
	if v, err := rt.Get(o, "body"); err == nil {
		switch {
		case v.IsString():
			opts.body = []byte(v.AsString().GoString())
		case v.IsNull() || v.IsUndefined():
		default:
			if b, err := rt.AppendJSON(nil, v); err == nil {
				opts.body = b
			}
		}
	}
	if v, err := rt.Get(o, "redirect"); err == nil && v.IsString() && v.AsString().GoString() == "manual" {
		opts.manualRedirect = true
	}
	return opts
}

func readStringMap(rt *moejs.Runtime, o moejs.Value) map[string]string {
	out := map[string]string{}
	gv, err := rt.ToGo(o)
	if err != nil {
		return out
	}
	m, ok := gv.(map[string]any)
	if !ok {
		return out
	}
	for k, v := range m {
		if s, ok := v.(string); ok {
			out[k] = s
		}
	}
	return out
}

// doFetch performs the request with manual redirect hops, validating
// every URL against the plugin allowlist and the SSRF rules.
func (c *callHolder) doFetch(ctx context.Context, m Manifest, rawURL string, opts fetchOpts) (moejs.Value, error) {
	if len(opts.body) > maxFetchReqBody {
		return moejs.Null(), fmt.Errorf("host.http.fetch: request body too large (%d > %d bytes)", len(opts.body), maxFetchReqBody)
	}
	secrets := c.authSecretValues(ctx, m)
	// The scrub set widens the resolved values with their prefixed
	// injection forms: an upstream that echoes back the exact header or
	// query value it received (prefix included) must not re-enter plugin
	// code, so every surface below — errors, headers, body — scrubs
	// against this set, never the bare secrets alone.
	scrubSet := make(map[string]string, len(secrets)*2)
	for field, secret := range secrets {
		scrubSet[field] = secret
	}
	for _, rule := range m.Auth {
		if secret, ok := secrets[rule.Field]; ok && secret != "" && rule.Prefix != "" {
			scrubSet[rule.Field+"#prefixed"] = rule.Prefix + secret
		}
	}
	urlStr := rawURL
	for hop := 0; ; hop++ {
		u, err := url.Parse(urlStr)
		if err != nil {
			return moejs.Null(), fmt.Errorf("host.http.fetch: bad url: %s", scrubSecretValues(err.Error(), scrubSet))
		}
		if err := c.host.checkURL("host.http.fetch", c.allowedHosts(), u); err != nil {
			// checkURL errors quote the refused host, and a redirect
			// Location can carry an injected credential into that host
			// text, so the refusal takes the same scrubbing as every
			// other error leaving this primitive.
			return moejs.Null(), fmt.Errorf("%s", scrubSecretValues(err.Error(), scrubSet))
		}
		var body io.Reader
		if len(opts.body) > 0 {
			body = bytes.NewReader(opts.body)
		}
		req, err := http.NewRequestWithContext(ctx, opts.method, urlStr, body)
		if err != nil {
			return moejs.Null(), fmt.Errorf("host.http.fetch: %s", scrubSecretValues(err.Error(), scrubSet))
		}
		for k, v := range opts.headers {
			req.Header.Set(k, v)
		}
		// Auth injection is host-side only and only for hosts the manifest
		// allowlists: a request that merely passed checkURL through the
		// AllowInternal loopback exception must not carry credentials to a
		// host the plugin never declared.
		if hostAllowed(c.allowedHosts(), u.Hostname()) {
			hopBody := applyAuthInjection(m, req, opts.body, secrets)
			if len(hopBody) > 0 {
				req.Body = io.NopCloser(bytes.NewReader(hopBody))
				req.GetBody = func() (io.ReadCloser, error) {
					return io.NopCloser(bytes.NewReader(hopBody)), nil
				}
				req.ContentLength = int64(len(hopBody))
			} else {
				req.Body = nil
				req.ContentLength = 0
			}
		}
		resp, err := c.host.client.Do(req)
		if err != nil {
			return moejs.Null(), c.fetchErrScrubbed(err, scrubSet)
		}
		if isRedirect(resp.StatusCode) && !opts.manualRedirect {
			loc := resp.Header.Get("Location")
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			if loc == "" || hop >= maxRedirects {
				return moejs.Null(), fmt.Errorf("host.http.fetch: too many redirects")
			}
			next, err := u.Parse(loc)
			if err != nil {
				return moejs.Null(), fmt.Errorf("host.http.fetch: bad redirect: %s", scrubSecretValues(err.Error(), scrubSet))
			}
			urlStr = next.String()
			if resp.StatusCode == http.StatusSeeOther || resp.StatusCode == http.StatusFound || resp.StatusCode == http.StatusMovedPermanently {
				// 303 and legacy 301/302 POSTs become GET with no body.
				if opts.method != http.MethodGet && opts.method != http.MethodHead {
					opts.method = http.MethodGet
					opts.body = nil
				}
			}
			continue
		}
		defer func() { resp.Body.Close() }()
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBody+1))
		if err != nil {
			return moejs.Null(), c.fetchErrScrubbed(err, scrubSet)
		}
		if len(data) > maxFetchBody {
			return moejs.Null(), fmt.Errorf("host.http.fetch: response body too large (>%d bytes)", maxFetchBody)
		}
		// The upstream can echo the injected credential back in its body:
		// scrub before the text crosses into plugin code.
		bodyText := scrubSecretValues(string(data), scrubSet)
		return c.rt.FromGo(map[string]any{
			"status":   resp.StatusCode,
			"headers":  headerMapScrubbed(resp.Header, scrubSet),
			"body":     bodyText,
			"bodyText": bodyText,
		})
	}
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

func (c *callHolder) storeGet(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v, err := c.store().Get(c.callCtx(), c.accountID, key)
		if err != nil {
			return moejs.Null(), err
		}
		if len(v) == 0 {
			return moejs.Null(), nil
		}
		return c.rt.ParseJSON(v)
	})
}

func (c *callHolder) storeSet(r *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	return c.promise(r, func() (moejs.Value, error) {
		key, err := storeKey(args)
		if err != nil {
			return moejs.Null(), err
		}
		v := moejs.Arg(args, 1)
		var raw []byte
		if v.IsString() || v.IsNumber() || v.IsBool() || v.IsNull() {
			// Scalars store as their JSON encoding (parseable on get).
			b, err := c.rt.AppendJSON(nil, v)
			if err != nil {
				return moejs.Null(), err
			}
			raw = b
		} else {
			b, err := c.rt.AppendJSON(nil, v)
			if err != nil {
				return moejs.Null(), fmt.Errorf("host.store.set: value is not JSON: %w", err)
			}
			raw = b
		}
		if err := c.store().Set(c.callCtx(), c.accountID, key, json.RawMessage(raw)); err != nil {
			return moejs.Null(), err
		}
		return c.rt.ParseJSON(raw)
	})
}

func (c *callHolder) store() StoreIface {
	if c.host.opts.Store == nil {
		// Disabled store: gets miss, sets throw via errStoreOff below.
		return errStore{}
	}
	return c.host.opts.Store
}

type errStore struct{}

func (errStore) Get(ctx context.Context, accountID, key string) (json.RawMessage, error) {
	return nil, nil
}
func (errStore) Set(ctx context.Context, accountID, key string, v json.RawMessage) error {
	return errors.New("host.store: no store configured on this host")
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
// through host.config.get at all. The manifest is the whitelist:
//
//   - a plugin declaring configFields may read its declared non-secret
//     fields plus any key its configGroups whitelist names; other
//     undeclared keys answer null. Its declared secrets are already
//     refused by isSecretConfigKey above, and the host still resolves
//     them host-side for auth injection.
//   - a webSearch plugin without configFields may read only what its
//     configGroups whitelist names; with neither declaration it reads
//     nothing, so a search plugin can never fall into the legacy
//     unrestricted branch and pull a gateway or another plugin's key.
//   - any other plugin with configGroups keeps that prefix/key
//     whitelist, and a plugin with neither declaration keeps the legacy
//     unrestricted default older plugins with no declarations rely on.
//
// Every branch then passes the host-wide secret registry: a key any
// loaded plugin declares secret (or the host registers as a built-in
// gateway secret) answers null even when a whitelist would have allowed
// it, because config storage is keyed by name only and the same row
// would otherwise hand one plugin's credential to another.
func (c *callHolder) configKeyReadableByPlugin(key string) bool {
	m := c.entry.plugin.Manifest
	if field, declared := m.declaredConfigField(key); declared {
		if field.Secret {
			return false
		}
	} else if len(m.ConfigFields) > 0 {
		if len(m.ConfigGroups) == 0 || !m.configGroupsAllow(key) {
			return false
		}
	} else if len(m.WebProviders) > 0 || c.hasCapability(CapWebSearch) {
		if len(m.ConfigGroups) == 0 || !m.configGroupsAllow(key) {
			return false
		}
	} else if len(m.ConfigGroups) > 0 && !m.configGroupsAllow(key) {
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
