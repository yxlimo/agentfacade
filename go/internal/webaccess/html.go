package webaccess

import (
	"errors"
	"fmt"
	"net/url"
	"strings"

	htmltomarkdown "github.com/JohannesKaufmann/html-to-markdown/v2"
	readability "github.com/go-shiori/go-readability"
)

// extractReadable converts an HTML page to readable Markdown via go-readability
// and html-to-markdown/v2.
func extractReadable(pageURL, body string) (title string, markdown string, err error) {
	u, err := url.Parse(pageURL)
	if err != nil {
		return "", "", fmt.Errorf("invalid page URL: %v", err)
	}
	parser := readability.NewParser()
	article, err := parser.Parse(strings.NewReader(body), u)
	if err != nil {
		return "", "", fmt.Errorf("Could not extract readable content from HTML structure: %v", err)
	}
	title = strings.TrimSpace(article.Title)
	md, convErr := htmltomarkdown.ConvertString(article.Content)
	if convErr != nil {
		return "", "", fmt.Errorf("Could not convert readable content to markdown: %v", convErr)
	}
	md = strings.TrimSpace(md)
	if md == "" {
		fallback := strings.TrimSpace(article.TextContent)
		if fallback == "" {
			return "", "", errors.New("Could not extract readable content from HTML structure")
		}
		md = fallback
	}
	if title == "" {
		title = extractTextTitle(md, pageURL)
	}
	return title, md, nil
}

// extractTextTitle finds a human-readable title for plain text/markdown or
// falls back to the URL path's last segment.
func extractTextTitle(text, pageURL string) string {
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "#") {
			if t := strings.TrimSpace(strings.TrimLeft(trimmed, "#")); t != "" {
				return t
			}
		}
		return trimmed
	}
	u, err := url.Parse(pageURL)
	if err == nil {
		segments := strings.Split(strings.TrimRight(u.Path, "/"), "/")
		if last := segments[len(segments)-1]; last != "" {
			return last
		}
	}
	return pageURL
}

func isTextContentType(contentType string) bool {
	media := mediaType(contentType)
	if strings.HasPrefix(media, "text/") {
		return true
	}
	switch media {
	case "application/json", "application/xml", "application/xhtml+xml",
		"application/javascript", "application/x-javascript", "application/ecmascript",
		"application/rss+xml", "application/atom+xml", "application/ld+json",
		"application/yaml", "application/x-yaml", "application/csv":
		return true
	}
	return strings.HasSuffix(media, "+json") || strings.HasSuffix(media, "+xml")
}

func mediaType(contentType string) string {
	media := strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
	return media
}

func isHTMLContentType(contentType string) bool {
	switch mediaType(contentType) {
	case "text/html", "application/xhtml+xml":
		return true
	}
	return false
}
