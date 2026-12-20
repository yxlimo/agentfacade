package webaccess

import (
	"net/url"
	"strings"
)

type domainFilterSet struct {
	allowed []string
	blocked []string
}

// normalizeDomain mirrors pi's domain-filter-normalization: strips a leading
// "-" marker, extracts the hostname, and rejects non-domain tokens.
func normalizeDomain(raw string) string {
	input := strings.ToLower(strings.TrimSpace(raw))
	if input == "" {
		return ""
	}
	if strings.HasPrefix(input, "-") {
		input = strings.TrimSpace(strings.TrimPrefix(input, "-"))
	}
	if input == "" {
		return ""
	}
	var host string
	probe := input
	if !strings.Contains(probe, "://") {
		probe = "https://" + probe
	}
	if u, err := url.Parse(probe); err == nil {
		host = u.Hostname()
	} else {
		host = strings.SplitN(strings.SplitN(input, "/", 2)[0], ":", 2)[0]
	}
	host = strings.Trim(host, ".")
	if host == "" {
		return ""
	}
	// Require a dot-separated domain shape; IPs are accepted as literal hosts.
	if isDomainName(host) {
		return host
	}
	return ""
}

func isDomainName(host string) bool {
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return false
	}
	for _, l := range labels {
		if l == "" {
			return false
		}
		for i := 0; i < len(l); i++ {
			c := l[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
				continue
			}
			return false
		}
	}
	last := labels[len(labels)-1]
	if len(last) < 2 {
		return false
	}
	for i := 0; i < len(last); i++ {
		if last[i] < 'a' || last[i] > 'z' {
			return false
		}
	}
	return true
}

func parseDomainFilter(raw []string) domainFilterSet {
	set := domainFilterSet{}
	for _, entry := range raw {
		domain := normalizeDomain(entry)
		if domain == "" {
			continue
		}
		if strings.HasPrefix(strings.TrimSpace(entry), "-") {
			set.blocked = appendUnique(set.blocked, domain)
		} else {
			set.allowed = appendUnique(set.allowed, domain)
		}
	}
	return set
}

func appendUnique(list []string, v string) []string {
	for _, existing := range list {
		if existing == v {
			return list
		}
	}
	return append(list, v)
}

func (f domainFilterSet) active() bool {
	return len(f.allowed) > 0 || len(f.blocked) > 0
}

func domainMatchesHost(host, domain string) bool {
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func (f domainFilterSet) matchesURL(rawURL string) bool {
	if !f.active() {
		return true
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Hostname() == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if len(f.allowed) > 0 {
		ok := false
		for _, d := range f.allowed {
			if domainMatchesHost(host, d) {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	for _, d := range f.blocked {
		if domainMatchesHost(host, d) {
			return false
		}
	}
	return true
}

func applyDomainFilter(hits []SearchHit, raw []string) []SearchHit {
	filters := parseDomainFilter(raw)
	if !filters.active() {
		return hits
	}
	out := make([]SearchHit, 0, len(hits))
	for _, h := range hits {
		if filters.matchesURL(h.URL) {
			out = append(out, h)
		}
	}
	return out
}

// buildDomainConstrainedQuery appends site:/NOT site: operators for providers
// that take filters through the query string (searxng, brave).
func buildDomainConstrainedQuery(query string, raw []string, notPrefix string) string {
	filters := parseDomainFilter(raw)
	parts := []string{query}
	if len(filters.allowed) == 1 {
		parts = append(parts, "site:"+filters.allowed[0])
	} else if len(filters.allowed) > 1 {
		clauses := make([]string, 0, len(filters.allowed))
		for _, d := range filters.allowed {
			clauses = append(clauses, "site:"+d)
		}
		parts = append(parts, strings.Join(clauses, " OR "))
	}
	for _, d := range filters.blocked {
		parts = append(parts, notPrefix+"site:"+d)
	}
	return strings.Join(parts, " ")
}
