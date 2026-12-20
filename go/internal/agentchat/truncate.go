package agentchat

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	generalMaxLines = 2000
	generalMaxBytes = 50 * 1024
	mcpMaxBytes     = 20 * 1024
	mcpKeepBytes    = 8 * 1024
)

// outputStore writes complete tool outputs to unique 0600 files under one dir
// and remembers which names it wrote. The registry of written names is what
// makes read_output_file safe: the output dir is a scratch area the gateway
// shares with every other process on the host, so only files this run created
// may be read back.
type outputStore struct {
	dir   string
	owned bool
	mu    sync.Mutex
	files map[string]bool
}

func newOutputStore(dir string) (*outputStore, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		// Without a configured dir the fallback must still be private: a
		// shared root such as /tmp would expose other processes' files and
		// leave this run's outputs behind.
		private, err := os.MkdirTemp("", "agentchat-output-")
		if err != nil {
			return nil, err
		}
		return &outputStore{dir: private, owned: true, files: map[string]bool{}}, nil
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(abs, 0o700); err != nil {
		return nil, err
	}
	return &outputStore{dir: abs, files: map[string]bool{}}, nil
}

// tracked maps a model-supplied path onto the base name of a file this store
// wrote. Absolute paths and relative paths alike are reduced to their base
// name: the store never honours a location, only its own write record.
func (o *outputStore) tracked(path string) (string, bool) {
	name := filepath.Base(path)
	if name == "" || name == "." || name == string(filepath.Separator) || strings.ContainsRune(name, 0) {
		return "", false
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.files[name] {
		return "", false
	}
	return name, true
}

// resolveReadable resolves a tracked name inside the store dir with the same
// symlink confinement used for plugin files; a swapped-in symlink still fails.
func (o *outputStore) resolveReadable(path string) (string, error) {
	name, ok := o.tracked(strings.TrimSpace(path))
	if !ok {
		return "", fmt.Errorf("path is not a tool output file saved by this run")
	}
	return resolveExistingFile(o.dir, name)
}

// close removes the private directory this store created for itself. A caller
// configured OutputDir is left alone: the operator owns that location.
func (o *outputStore) close() {
	if o == nil || !o.owned {
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	_ = os.RemoveAll(o.dir)
	o.files = map[string]bool{}
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		// crypto/rand should never fail; a fixed fallback still keeps the
		// 0600/O_EXCL write path from claiming success without entropy.
		for i := range b {
			b[i] = byte(i*31 + 7)
		}
	}
	return hex.EncodeToString(b)
}

func (o *outputStore) writeFull(content string) (string, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		name := "agentchat-output-" + randomHex(16) + ".txt"
		path := filepath.Join(o.dir, name)
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			lastErr = err
			continue
		}
		if _, werr := f.WriteString(content); werr != nil {
			_ = f.Close()
			_ = os.Remove(path)
			return "", werr
		}
		if cerr := f.Close(); cerr != nil {
			return "", cerr
		}
		_ = os.Chmod(path, 0o600)
		if o.files == nil {
			o.files = map[string]bool{}
		}
		o.files[name] = true
		return path, nil
	}
	if lastErr == nil {
		lastErr = os.ErrExist
	}
	return "", lastErr
}

func countLines(text string) int {
	if text == "" {
		return 0
	}
	n := strings.Count(text, "\n")
	if !strings.HasSuffix(text, "\n") {
		n++
	}
	return n
}

func headValidUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func tailValidUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	start := len(s) - n
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return s[start:]
}

func firstLines(text string, maxLines int) string {
	if maxLines <= 0 {
		return ""
	}
	pos := 0
	lines := 0
	for pos < len(text) {
		idx := strings.IndexByte(text[pos:], '\n')
		if idx < 0 {
			if lines < maxLines {
				return text
			}
			return text[:pos]
		}
		lines++
		pos += idx + 1
		if lines >= maxLines {
			return text[:pos]
		}
	}
	return text
}

// applyResultLimits scrubs then truncates model-visible output:
// general tools use 2000 lines or 50KB whichever hits first; MCP tools over
// 20KB keep head+tail and point at the full output file.
func applyResultLimits(store *outputStore, kind string, text string, scrub func(string) string) string {
	if scrub != nil {
		text = scrub(text)
	}
	if kind == "mcp" && len(text) > mcpMaxBytes {
		head := headValidUTF8(text, mcpKeepBytes)
		tail := tailValidUTF8(text, mcpKeepBytes)
		path, err := store.writeFull(text)
		if err != nil {
			return head + "\n\n[... output truncated; full output could not be saved ...]\n\n" + tail
		}
		omitted := len(text) - len(head) - len(tail)
		if omitted < 0 {
			omitted = 0
		}
		marker := "\n\n[... " + itoa(omitted) + " bytes omitted; full output saved to " + path +
			" - use read_output_file with this path and offset/limit to inspect it ...]\n\n"
		return head + marker + tail
	}
	if countLines(text) <= generalMaxLines && len(text) <= generalMaxBytes {
		return text
	}
	prefix := firstLines(text, generalMaxLines)
	if len(prefix) > generalMaxBytes {
		prefix = headValidUTF8(prefix, generalMaxBytes)
	}
	path, err := store.writeFull(text)
	if err != nil {
		return prefix + "\n\n[... output truncated; full output could not be saved ...]"
	}
	return prefix + "\n\n[... output truncated (limit " + itoa(generalMaxLines) + " lines / " +
		itoa(generalMaxBytes) + " bytes); full output saved to " + path +
		" - use read_output_file with this path and offset/limit to inspect it ...]"
}

// itoa avoids pulling strconv into every call site.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
