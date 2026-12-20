package webaccess

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
)

const maxFetchRedirects = 5

// lookupIPs resolves host through the injected resolver, defaulting to the
// system resolver.
func (s *Service) lookupIPs(ctx context.Context, host string) ([]net.IP, error) {
	if s != nil && s.opts.LookupIP != nil {
		return s.opts.LookupIP(ctx, host)
	}
	return net.DefaultResolver.LookupIP(ctx, "ip", host)
}

func normalizeHostname(host string) string {
	h := strings.ToLower(strings.TrimSpace(host))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	h = strings.TrimSuffix(h, ".")
	return h
}

func isInternalHostname(host string) bool {
	h := normalizeHostname(host)
	return h == "localhost" || strings.HasSuffix(h, ".localhost") ||
		h == "metadata.google.internal" || strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal")
}

// blockedIP rejects every non-public range pi-web-access rejects plus IPv6
// multicast; metadata 169.254.169.254 is covered by link-local.
func blockedIP(ip net.IP) bool {
	if len(ip) == 0 {
		return true
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return true
	}
	addr = addr.Unmap()
	if !addr.IsValid() {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		a, bb := b[0], b[1]
		return a == 0 ||
			a == 10 ||
			a == 127 ||
			(a == 100 && bb >= 64 && bb <= 127) ||
			(a == 169 && bb == 254) ||
			(a == 172 && bb >= 16 && bb <= 31) ||
			(a == 192 && bb == 168) ||
			(a == 198 && (bb == 18 || bb == 19)) ||
			a >= 224
	}
	return addr.IsUnspecified() ||
		addr.IsLoopback() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsInterfaceLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsPrivate()
}

// validateFetchURL enforces the web_fetch SSRF boundary: http/https only,
// localhost names blocked, and every resolved address must be public. It never
// has an allow-loopback switch; provider base URLs use a separate check.
func (s *Service) validateFetchURL(ctx context.Context, raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("URL must not be empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid URL: %v", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("Only HTTP and HTTPS URLs can be fetched")
	}
	host := normalizeHostname(u.Hostname())
	if host == "" {
		return nil, errors.New("URL must include a hostname")
	}
	if isInternalHostname(host) {
		return nil, fmt.Errorf("Blocked internal hostname: %s", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if blockedIP(ip) {
			return nil, fmt.Errorf("Blocked internal address for %s: %s", host, host)
		}
		return u, nil
	}
	ips, err := s.lookupIPs(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("Failed to resolve %s: %v", host, err)
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("Failed to resolve %s: no addresses returned", host)
	}
	for _, ip := range ips {
		if blockedIP(ip) {
			return nil, fmt.Errorf("Blocked internal address for %s: %s", host, ip.String())
		}
	}
	return u, nil
}

// providerBaseHostAllowed gates self-hosted provider endpoints (searxng and
// ollama): loopback/private targets need WEB_TOOLS_ALLOW_PRIVATE_HOSTS=true.
func (s *Service) providerBaseHostAllowed(ctx context.Context, rawBase string) bool {
	u, err := url.Parse(strings.TrimSpace(rawBase))
	if err != nil || u.Hostname() == "" {
		return false
	}
	host := normalizeHostname(u.Hostname())
	if isInternalHostname(host) {
		return s.allowPrivateHosts(ctx)
	}
	if ip := net.ParseIP(host); ip != nil && blockedIP(ip) {
		return s.allowPrivateHosts(ctx)
	}
	return true
}

func joinURLPath(base, path string) string {
	b := strings.TrimRight(strings.TrimSpace(base), "/")
	if path == "" {
		return b
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return b + path
}
