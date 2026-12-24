// Package pluginrt host.oauth transport: the OAuth SDKs do their own HTTP, so
// the host hands them an *http.Client whose transport applies the same allowlist
// and SSRF discipline as host.http.fetch. Without this the SDKs would bypass the
// plugin sandbox by dialing whatever URL a metadata document named.

package pluginrt

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// oauthOp is the prefix every sandbox refusal carries for OAuth traffic.
const oauthOp = "host.oauth"

// guardedTransport validates every request — including each redirect hop, which
// the client re-enters through this transport — and caps the response body.
type guardedTransport struct {
	host     *Host
	hosts    []string
	base     http.RoundTripper
	capture  *metadataCapture
}

func (t *guardedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		return nil, errors.New("host.oauth: request without url")
	}
	if err := t.host.checkURL(oauthOp, t.hosts, req.URL); err != nil {
		return nil, err
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	resp.Body = &cappedBody{inner: resp.Body, limit: maxFetchBody}
	if t.capture != nil && isDiscoveryDocument(req) && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		body, rerr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if rerr != nil {
			return nil, rerr
		}
		t.capture.set(body, req.URL.String())
		resp.Body = io.NopCloser(bytes.NewReader(body))
	}
	return resp, nil
}

// isDiscoveryDocument reports whether this request reads a well-known metadata
// document. The capture never sees token or registration responses, so it cannot
// hold an access token or a client secret.
func isDiscoveryDocument(req *http.Request) bool {
	return req.Method == http.MethodGet && strings.Contains(req.URL.Path, "/.well-known/")
}

// cappedBody fails the read once the response exceeds the host's body cap, the
// same limit host.http.fetch enforces.
type cappedBody struct {
	inner io.ReadCloser
	limit int
	read  int
}

func (b *cappedBody) Read(p []byte) (int, error) {
	n, err := b.inner.Read(p)
	b.read += n
	if b.read > b.limit {
		return n, fmt.Errorf("host.oauth: response body too large (>%d bytes)", b.limit)
	}
	return n, err
}

func (b *cappedBody) Close() error { return b.inner.Close() }

// metadataCapture keeps the last 2xx well-known body together with its source
// URL. The SDK metadata type does not model non-standard extension fields, so
// the adapter reads authorization_handoff_endpoint back from the raw document
// and refuses it unless the source URL matches the accepted issuer's origin.
// One host.oauth method call gets one fresh capture, so no cross-call state
// exists; the mutex only guards an SDK implementation that fans out later.
type metadataCapture struct {
	mu        sync.Mutex
	body      []byte
	sourceURL string
}

func (c *metadataCapture) set(body []byte, sourceURL string) {
	c.mu.Lock()
	c.body = append([]byte(nil), body...)
	c.sourceURL = sourceURL
	c.mu.Unlock()
}

func (c *metadataCapture) raw() (body []byte, sourceURL string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.body...), c.sourceURL
}

// oauthClient builds the guarded client an OAuth call uses for one plugin. The
// redirect policy is part of the sandbox: a request that carries a body (token
// exchange, refresh, registration) is never replayed to another origin, because
// that body is where the client secret, the authorization code or the refresh
// token live.
func (h *Host) oauthClient(hosts []string) (*http.Client, *metadataCapture) {
	base := http.RoundTripper(http.DefaultTransport)
	var timeout time.Duration
	if h.client != nil {
		timeout = h.client.Timeout
		if h.client.Transport != nil {
			base = h.client.Transport
		}
	}
	capture := &metadataCapture{}
	return &http.Client{
		Timeout:   timeout,
		Transport: &guardedTransport{host: h, hosts: hosts, base: base, capture: capture},
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return fmt.Errorf("%s: too many redirects", oauthOp)
			}
			if req.Method != http.MethodGet && req.Method != http.MethodHead {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}, capture
}
