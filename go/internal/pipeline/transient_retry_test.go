package pipeline

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
)

// scriptedUpstream answers from a per-attempt script: attempts beyond the
// script repeat its last entry. It records every attempt's body so tests can
// prove a retry resends the identical request.
type scriptedUpstream struct {
	statuses  []int
	bodies    []string
	calls     atomic.Int32
	reqBodies [][]byte
}

func (s *scriptedUpstream) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := int(s.calls.Add(1)) - 1
		if n >= len(s.statuses) {
			n = len(s.statuses) - 1
		}
		b, _ := io.ReadAll(r.Body)
		s.reqBodies = append(s.reqBodies, b)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(s.statuses[n])
		_, _ = w.Write([]byte(s.bodies[n]))
	})
}

func retryRecorder() (*Pipe, *[]time.Duration) {
	sleeps := &[]time.Duration{}
	return &Pipe{RetrySleep: func(d time.Duration) { *sleeps = append(*sleeps, d) }}, sleeps
}

func wantSleeps(t *testing.T, got []time.Duration, want ...time.Duration) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("retry sleeps = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("retry sleeps = %v, want %v", got, want)
		}
	}
}

// Two transient 502s then a 200 on the same target must succeed, resending
// the identical request body on every attempt with 300ms then 900ms backoff.
func TestForwardRetriesTransient5xxThenSucceeds(t *testing.T) {
	up := &scriptedUpstream{
		statuses: []int{502, 502, 200},
		bodies:   []string{`{"error":"boom-1"}`, `{"error":"boom-2"}`, chatRespBody},
	}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	p, sleeps := retryRecorder()
	status, events, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: srv.URL, Dialect: dialect.DialectChat, APIKey: "k-1"})
	if err != nil {
		t.Fatalf("Forward after two 502s: %v, want success on the third attempt", err)
	}
	if status != 200 {
		t.Fatalf("status = %d, want 200", status)
	}
	if len(events) == 0 {
		t.Fatal("events empty, want the successful reply decoded")
	}
	if n := up.calls.Load(); n != 3 {
		t.Fatalf("upstream calls = %d, want 3 (first + 2 retries)", n)
	}
	wantSleeps(t, *sleeps, 300*time.Millisecond, 900*time.Millisecond)
	for i := 1; i < len(up.reqBodies); i++ {
		if string(up.reqBodies[i]) != string(up.reqBodies[0]) {
			t.Fatalf("attempt %d body = %s, want identical resend of %s", i+1, up.reqBodies[i], up.reqBodies[0])
		}
	}
}

// When every attempt answers 5xx the last reply's status and body must
// surface verbatim as the exhausted error.
func TestForwardTransient5xxExhaustedReturnsLastUpstreamError(t *testing.T) {
	up := &scriptedUpstream{
		statuses: []int{502, 503, 502},
		bodies:   []string{`{"error":"boom-1"}`, `{"error":"boom-2"}`, `{"error":"boom-last"}`},
	}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	p, sleeps := retryRecorder()
	status, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: srv.URL, Dialect: dialect.DialectChat})
	if err == nil {
		t.Fatal("err = nil, want exhausted *UpstreamError")
	}
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		t.Fatalf("err %T %v is not *UpstreamError", err, err)
	}
	if ue.Status != 502 || string(ue.Body) != `{"error":"boom-last"}` {
		t.Fatalf("UpstreamError = {%d %q}, want the last attempt's {502 boom-last}", ue.Status, ue.Body)
	}
	if status != 502 {
		t.Fatalf("returned status = %d, want 502", status)
	}
	if n := up.calls.Load(); n != 3 {
		t.Fatalf("upstream calls = %d, want 3 (first + 2 retries)", n)
	}
	wantSleeps(t, *sleeps, 300*time.Millisecond, 900*time.Millisecond)
}

// Client-side statuses are verdicts, not transients: 400/401/402/429 must
// never be retried on the same target.
func TestForwardDoesNotRetryClientStatuses(t *testing.T) {
	for _, status := range []int{400, 401, 402, 429} {
		up := &scriptedUpstream{statuses: []int{status}, bodies: []string{`{"error":"verdict"}`}}
		srv := httptest.NewServer(up.handler())
		p, sleeps := retryRecorder()
		_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
			Upstream{Base: srv.URL, Dialect: dialect.DialectChat})
		srv.Close()
		var ue *UpstreamError
		if !errors.As(err, &ue) || ue.Status != status {
			t.Fatalf("status %d: err = %v, want *UpstreamError {%d}", status, err, status)
		}
		if n := up.calls.Load(); n != 1 {
			t.Fatalf("status %d: upstream calls = %d, want 1 (no retry)", status, n)
		}
		wantSleeps(t, *sleeps)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Connection failures are transient: two refused dials then a real reply on
// the same target must succeed with the standard backoff sleeps.
func TestForwardRetriesConnectionErrors(t *testing.T) {
	var calls atomic.Int32
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		n := calls.Add(1)
		_, _ = io.Copy(io.Discard, r.Body)
		if n < 3 {
			return nil, errors.New("dial tcp 127.0.0.1:1: connect: connection refused")
		}
		return &http.Response{
			StatusCode: 200,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(chatRespBody)),
			Request:    r,
		}, nil
	})}

	p, sleeps := retryRecorder()
	status, events, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: "http://upstream.invalid", Dialect: dialect.DialectChat, Client: client})
	if err != nil {
		t.Fatalf("Forward after two connection failures: %v, want success on the third attempt", err)
	}
	if status != 200 || len(events) == 0 {
		t.Fatalf("status = %d events = %v, want 200 with decoded events", status, events)
	}
	if n := calls.Load(); n != 3 {
		t.Fatalf("transport calls = %d, want 3 (first + 2 retries)", n)
	}
	wantSleeps(t, *sleeps, 300*time.Millisecond, 900*time.Millisecond)
}

type timeoutNetError struct{}

func (timeoutNetError) Error() string   { return "i/o timeout" }
func (timeoutNetError) Timeout() bool   { return true }
func (timeoutNetError) Temporary() bool { return true }

// Timeouts are not retried: the request may already have been processed
// upstream, so a timeout surfaces immediately.
func TestForwardDoesNotRetryTimeouts(t *testing.T) {
	var calls atomic.Int32
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		return nil, &url.Error{Op: "Post", URL: r.URL.String(), Err: timeoutNetError{}}
	})}

	p, sleeps := retryRecorder()
	_, _, _, err := p.Forward(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: "http://upstream.invalid", Dialect: dialect.DialectChat, Client: client})
	if err == nil {
		t.Fatal("err = nil, want the timeout to surface")
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("transport calls = %d, want 1 (timeouts are not retried)", n)
	}
	wantSleeps(t, *sleeps)
}

// Streaming retries happen only before the reply starts: two 502s then a
// healthy stream must deliver one clean event sequence from the third try.
func TestForwardStreamRetriesTransient5xxBeforeFirstEvent(t *testing.T) {
	sse := "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"recovered\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
		"data: [DONE]\n\n"
	up := &scriptedUpstream{
		statuses: []int{502, 502, 200},
		bodies:   []string{`{"error":"boom-1"}`, `{"error":"boom-2"}`, sse},
	}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	p, sleeps := retryRecorder()
	var got []ir.Event
	status, _, err := p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: srv.URL, Dialect: dialect.DialectChat},
		func(ev ir.Event) error { got = append(got, ev); return nil })
	if err != nil {
		t.Fatalf("ForwardStream after two 502s: %v, want success on the third attempt", err)
	}
	if status != 200 {
		t.Fatalf("status = %d, want 200", status)
	}
	if n := up.calls.Load(); n != 3 {
		t.Fatalf("upstream calls = %d, want 3 (first + 2 retries)", n)
	}
	wantSleeps(t, *sleeps, 300*time.Millisecond, 900*time.Millisecond)
	kinds := eventKinds(got)
	want := []ir.EventKind{ir.KStart, ir.KText, ir.KStop}
	if len(kinds) != len(want) {
		t.Fatalf("stream kinds = %v, want %v (one clean sequence)", kinds, want)
	}
	for i := range want {
		if kinds[i] != want[i] {
			t.Fatalf("stream kinds = %v, want %v (one clean sequence)", kinds, want)
		}
	}
}

// Once an event has been emitted to the sink a failure must never be
// retried, because the client already saw part of this reply.
func TestForwardStreamDoesNotRetryAfterFirstEvent(t *testing.T) {
	sse := "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":null}]}\n\n" +
		"data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"m\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\n" +
		"data: [DONE]\n\n"
	up := &scriptedUpstream{statuses: []int{200}, bodies: []string{sse}}
	srv := httptest.NewServer(up.handler())
	defer srv.Close()

	p, sleeps := retryRecorder()
	boom := errors.New("sink boom")
	status, _, err := p.ForwardStream(context.Background(), dialect.DialectChat, []byte(chatReqBody),
		Upstream{Base: srv.URL, Dialect: dialect.DialectChat},
		func(ev ir.Event) error { return boom })
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the sink error verbatim", err)
	}
	if status != 200 {
		t.Fatalf("status = %d, want 200 (headers arrived before the sink failed)", status)
	}
	if n := up.calls.Load(); n != 1 {
		t.Fatalf("upstream calls = %d, want 1 (no retry once an event was emitted)", n)
	}
	wantSleeps(t, *sleeps)
}
