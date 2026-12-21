// host.oauth surface helpers: parameter decoding and result shaping for the
// OAuth primitives plugins call. The protocol work itself lives in
// internal/oauth, which wraps the OAuth SDKs; this file is the JS bridge plus the
// sandboxed client wiring.

package pluginrt

import (
	"encoding/json"
	"fmt"

	"github.com/MoeForge/moejs"

	"agentfacade/internal/oauth"
)

// oauthService builds the Go OAuth service for this call. Each call gets a fresh
// guarded client (bound to the calling plugin's manifest) and a fresh metadata
// capture, so one plugin's OAuth traffic can never reuse another plugin's
// sandbox state.
func (c *callHolder) oauthService() (*oauth.Service, *metadataCapture) {
	client, capture := c.host.oauthClient(c.entry.plugin.Manifest)
	return oauth.New(oauth.Options{
		Client:      client,
		Now:         c.host.now,
		RawMetadata: capture.raw,
	}), capture
}

// oauthObject builds the `host.oauth` namespace. Every member returns a promise,
// like host.http.fetch: the work runs on the plugin goroutine inside the call
// deadline and the promise settles before the host function returns.
func (c *callHolder) oauthObject() map[string]any {
	methods := map[string]func(*moejs.Realm, []moejs.Value) (moejs.Value, error){
		"pkce":                        c.oauthPKCE,
		"discoverProtectedResource":   c.oauthDiscoverProtectedResource,
		"discoverAuthorizationServer": c.oauthDiscoverAuthorizationServer,
		"registerClient":              c.oauthRegisterClient,
		"authorizationUrl":            c.oauthAuthorizationURL,
		"exchangeCode":                c.oauthExchangeCode,
		"refresh":                     c.oauthRefresh,
		"deviceAuthorize":             c.oauthDeviceAuthorize,
		"deviceAccessToken":           c.oauthDeviceAccessToken,
	}
	out := make(map[string]any, len(methods))
	for name, fn := range methods {
		out[name] = c.oauthMethod(name, fn)
	}
	return out
}

// oauthMethod adapts one Go handler to a promise-returning native function and
// records failures without credentials (the oauth package scrubs errors).
func (c *callHolder) oauthMethod(name string, fn func(*moejs.Realm, []moejs.Value) (moejs.Value, error)) moejs.NativeFunc {
	return moejs.NativeFunc(func(r *moejs.Realm, _ moejs.Value, args []moejs.Value) (moejs.Value, error) {
		return c.promise(r, func() (moejs.Value, error) {
			v, err := fn(r, args)
			if err != nil {
				c.host.logger.WarnContext(c.callCtx(), "pluginrt: host.oauth call failed",
					"plugin", c.pluginID(), "op", name, "error", err.Error())
			}
			return v, err
		})
	})
}

// oauthArgs decodes the single options object of an OAuth call. The SDK-facing
// structs carry the JSON field names, so the JS surface stays camelCase.
func (c *callHolder) oauthArgs(args []moejs.Value, name string, dst any) error {
	a := moejs.Arg(args, 0)
	if !a.IsObject() {
		return fmt.Errorf("host.oauth.%s: options object required", name)
	}
	raw, err := c.rt.AppendJSON(nil, a)
	if err != nil {
		return fmt.Errorf("host.oauth.%s: options: %w", name, err)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return fmt.Errorf("host.oauth.%s: options: %w", name, err)
	}
	return nil
}

// oauthResult converts a service result to the JS value plugins read.
func (c *callHolder) oauthResult(v any) (moejs.Value, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return moejs.Null(), fmt.Errorf("host.oauth: result: %w", err)
	}
	return c.rt.ParseJSON(raw)
}

func (c *callHolder) oauthPKCE(_ *moejs.Realm, _ []moejs.Value) (moejs.Value, error) {
	svc, _ := c.oauthService()
	return c.oauthResult(svc.PKCE())
}

func (c *callHolder) oauthDiscoverProtectedResource(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p struct {
		ServerURL string `json:"serverUrl"`
	}
	if err := c.oauthArgs(args, "discoverProtectedResource", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	got, err := svc.DiscoverProtectedResource(c.callCtx(), p.ServerURL)
	if err != nil {
		// A mismatch is reported with the oauth sentinel so the plugin can tell
		// "this resource is someone else's" from "nothing answered".
		return moejs.Null(), err
	}
	return c.oauthResult(got)
}

func (c *callHolder) oauthDiscoverAuthorizationServer(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p struct {
		Issuer string `json:"issuer"`
	}
	if err := c.oauthArgs(args, "discoverAuthorizationServer", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	meta, err := svc.DiscoverAuthorizationServer(c.callCtx(), p.Issuer)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(meta)
}

func (c *callHolder) oauthRegisterClient(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.RegistrationRequest
	if err := c.oauthArgs(args, "registerClient", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	got, err := svc.RegisterClient(c.callCtx(), p)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(got)
}

func (c *callHolder) oauthAuthorizationURL(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.AuthorizationRequest
	if err := c.oauthArgs(args, "authorizationUrl", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	raw, err := svc.AuthorizationURL(p)
	if err != nil {
		return moejs.Null(), err
	}
	return moejs.String(raw), nil
}

func (c *callHolder) oauthExchangeCode(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.ExchangeRequest
	if err := c.oauthArgs(args, "exchangeCode", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	tok, err := svc.ExchangeCode(c.callCtx(), p)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(tok)
}

func (c *callHolder) oauthRefresh(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.RefreshRequest
	if err := c.oauthArgs(args, "refresh", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	tok, err := svc.Refresh(c.callCtx(), p)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(tok)
}

func (c *callHolder) oauthDeviceAuthorize(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.DeviceAuthorizeRequest
	if err := c.oauthArgs(args, "deviceAuthorize", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	got, err := svc.DeviceAuthorize(c.callCtx(), p)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(got)
}

func (c *callHolder) oauthDeviceAccessToken(_ *moejs.Realm, args []moejs.Value) (moejs.Value, error) {
	var p oauth.DeviceAccessTokenRequest
	if err := c.oauthArgs(args, "deviceAccessToken", &p); err != nil {
		return moejs.Null(), err
	}
	svc, _ := c.oauthService()
	tok, err := svc.DeviceAccessToken(c.callCtx(), p)
	if err != nil {
		return moejs.Null(), err
	}
	return c.oauthResult(tok)
}

