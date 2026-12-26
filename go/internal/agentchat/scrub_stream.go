package agentchat

import "strings"

// streamScrubber redacts credential values from text that arrives in chunks.
// Scrubbing each chunk on its own leaks a secret split across two deltas (the
// half in each delta matches nothing), so the scrubber holds back any suffix
// that could still become part of a credential and emits everything before it.
// Without configured values it is a pass-through: there is nothing to hide.
type streamScrubber struct {
	scrub   func(string) string
	values  []string
	pending string
}

func newStreamScrubber(values []string, scrub func(string) string) *streamScrubber {
	trimmed := make([]string, 0, len(values))
	for _, v := range values {
		if v != "" {
			trimmed = append(trimmed, v)
		}
	}
	return &streamScrubber{scrub: scrub, values: trimmed}
}

// push adds one chunk and returns the text that is safe to emit now.
func (s *streamScrubber) push(chunk string) string {
	if s == nil {
		return chunk
	}
	if len(s.values) == 0 || s.scrub == nil {
		return chunk
	}
	s.pending += chunk
	keep := s.safeSplit()
	if keep <= 0 {
		return ""
	}
	head := s.pending[:keep]
	s.pending = s.pending[keep:]
	return s.scrub(head)
}

// flush releases whatever the scrubber still held; call it once the stream of
// this step is complete, otherwise the tail of the answer never reaches the
// panel or the history.
func (s *streamScrubber) flush() string {
	if s == nil || len(s.values) == 0 || s.scrub == nil {
		return ""
	}
	tail := s.pending
	s.pending = ""
	if tail == "" {
		return ""
	}
	return s.scrub(tail)
}

// safeSplit reports how many leading bytes of pending can be emitted. A cut is
// only safe when no credential occurrence straddles it and no suffix of the
// held text is still a prefix of a credential.
func (s *streamScrubber) safeSplit() int {
	keep := len(s.pending)
	// A held suffix that is still a credential prefix pins the cut before it
	for _, v := range s.values {
		if bound, ok := s.prefixBound(v); ok && bound < keep {
			keep = bound
		}
	}
	// An occurrence straddling the cut would be emitted half-raw, so the cut
	// moves in front of it; the loop repeats because the new cut can straddle
	// an earlier occurrence
	for pass := 0; pass <= len(s.pending)+2; pass++ {
		moved := false
		for _, v := range s.values {
			if cut, ok := s.straddled(v, keep); ok {
				keep = cut
				moved = true
			}
		}
		if !moved {
			return keep
		}
	}
	// No proof of safety is better than a leaked fragment: hold everything
	// until flush scrubs the whole remainder
	return 0
}

// prefixBound reports the earliest position from which the pending text ends
// with a proper prefix of v; holding from there keeps the fragment undivided.
func (s *streamScrubber) prefixBound(v string) (int, bool) {
	suffix := len(v) - 1
	if suffix <= 0 || len(s.pending) == 0 {
		return 0, false
	}
	if suffix > len(s.pending) {
		suffix = len(s.pending)
	}
	for k := suffix; k > 0; k-- {
		if strings.HasSuffix(s.pending, v[:k]) {
			return len(s.pending) - k, true
		}
	}
	return 0, false
}

// straddled reports the start of an occurrence of v that begins before cut and
// ends after it, if any.
func (s *streamScrubber) straddled(v string, cut int) (int, bool) {
	length := len(v)
	if length == 0 || cut <= 0 || cut >= len(s.pending) {
		return 0, false
	}
	from := cut - length + 1
	if from < 0 {
		from = 0
	}
	for from < cut {
		idx := strings.Index(s.pending[from:], v)
		if idx < 0 {
			return 0, false
		}
		idx += from
		if idx >= cut {
			return 0, false
		}
		if idx+length > cut {
			return idx, true
		}
		from = idx + 1
	}
	return 0, false
}
