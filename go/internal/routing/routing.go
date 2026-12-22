package routing

import (
	"errors"
	"fmt"
	"strings"
)

// Candidate is one thing that can be tried. ID names it (logs, tried lists);
// Weight is its priority under priority/fallback (bigger first) and its
// share under rendezvous (bigger share of sessions; <= 0 takes none);
// Payload carries whatever the caller needs to run it (an upstream binding,
// an account row) — the engine never inspects it. TS: SelectionCandidate
// {id, weight, run}; the run closure becomes Select's run argument here, so
// one candidate shape serves both levels without per-candidate closures.
type Candidate struct {
	ID      string
	Weight  int
	Payload any
}

// Classifier is implemented by an error that carries its own FailureKind.
// A platform classifier (status/business-code → kind, the TS
// classifyUpstreamError table) tags the error it returns, and Select reads
// the tag through errors.As. This is the dispatch order's "ClassifyError
// 接口或包装类型" slot: implement this interface, or wrap with
// FailureError (below), or return a *FailureError sentinel — Select treats
// them alike.
type Classifier interface {
	FailureKind() FailureKind
}

// Classify returns the FailureKind tagged on err (by the first Classifier
// in its chain), or ("", false) when err carries no tag. An untagged error
// degrades nowhere: Select throws it as-is and tries no next candidate —
// the TS unknown-word verdict (classifyUpstreamError: unknown ⇒
// degradable=false), reached here by absence of a tag rather than by a word.
func Classify(err error) (FailureKind, bool) {
	var c Classifier
	if errors.As(err, &c) {
		return c.FailureKind(), true
	}
	return "", false
}

// FailureError wraps an underlying error with the FailureKind a platform
// classifier assigned it. It is the one concrete tag type callers need:
// `return zero, routing.FailureError{Kind: routing.FailureNoBalance, Err: err}`.
// Unwrap preserves errors.Is/As against the underlying error, so upstream
// sentinels (client-gone, context errors) stay reachable. *FailureError
// itself implements Classifier.
type FailureError struct {
	Kind FailureKind
	Err  error
}

// Error returns the underlying error's message (the tag adds no prose: the
// client-facing error is the upstream's own, exactly as TS select rethrows
// the original error rather than a synthesized one).
func (e *FailureError) Error() string {
	if e == nil || e.Err == nil {
		return "routing: failure"
	}
	return e.Err.Error()
}

// Unwrap returns the underlying error.
func (e *FailureError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// FailureKind returns the tagged kind.
func (e *FailureError) FailureKind() FailureKind {
	if e == nil {
		return ""
	}
	return e.Kind
}

// Fail tags err with kind, for callers that classified an error outside
// their run closure. A nil err stays nil.
func Fail(kind FailureKind, err error) error {
	if err == nil {
		return nil
	}
	return &FailureError{Kind: kind, Err: err}
}

// ErrNoCandidate is returned by Select when the candidate list is empty
// (after rendezvous filtering, when applicable). TS correspondence:
// selection.ts failureOf with no candidates — the caller's failure hook
// shapes it; here Select owns no client-facing error type, so it returns
// this sentinel wrapped with the last error when there is one. Callers
// that need a shaped error wrap Select's result at their own layer.
var ErrNoCandidate = errors.New("routing: no candidate could serve the request")

// ErrClientGone is the sentinel a run returns (possibly wrapped) when the
// caller hung up. Tagged FailureClientGone it never degrades — at either
// level, under any DegradeSet, including RootDegradeAll — by engine rule,
// not by preset membership (TS: ClientGoneError is excluded by the
// aggregate predicate and never moves on; the port's DegradeClientGoneNone
// preset below is empty). A bare errors.Is(err, ErrClientGone) counts the
// same as an explicit FailureClientGone tag.
var ErrClientGone = errors.New("routing: client gone")

// IsClientGone reports whether err is a client-gone failure: tagged
// FailureClientGone, or wrapping ErrClientGone.
func IsClientGone(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrClientGone) {
		return true
	}
	kind, ok := Classify(err)
	return ok && kind == FailureClientGone
}

// sessionKeyOf resolves the rendezvous key from the Affinity axis and
// Selector.SessionKey, and reports whether affinity is session at all.
// AffinitySessionKey(k) carries the key on the Affinity value itself
// ("session:"+k); the bare AffinitySession spelling takes the key from
// SessionKey. AffinityOff is the only non-session affinity.
func sessionKeyOf(sel Selector) (key string, session bool) {
	if sel.Affinity == AffinityOff {
		return "", false
	}
	if rest, found := strings.CutPrefix(string(sel.Affinity), "session:"); found {
		if rest != "" {
			return rest, true
		}
		return sel.SessionKey, true
	}
	// AffinitySession, "" (zero), or an unknown spelling: session affinity
	// (fail-closed for rendezvous — see Affinity docs in order.go).
	return sel.SessionKey, true
}

// Selector is the three-axis choice for one Select call.
//
//	Order     sequencing (required; "" is rejected as unknown).
//	Degrade   the failure kinds that move on to the next candidate. A
//	          failure outside the set is thrown as-is. nil/empty means:
//	          expiry order degrades only on no-balance
//	          (PlatformNoBalanceOnly — TS expiry_first's hook); every
//	          other order degrades on nothing (TS single).
//	Affinity  session-keyed rendezvous, or off (see Affinity). The zero
//	          value counts as session (fail-closed for rendezvous).
//	          AffinitySessionKey(k) carries the key on this axis.
//	KeyProvider  expiry order only: the ranking key of a candidate, read
//	          fresh before every pick. ok=false means "unknown" — the
//	          candidate stays in play, behind every readable one
//	          (unknown ≠ broke). Nil KeyProvider falls back to weight
//	          order (heaviest first), so expiry without a provider still
//	          moves on only on no-balance.
//	KeyProvider  expiry order only: the ranking key of a candidate, read
//	          fresh before every pick. ok=false means "unknown" — the
//	          candidate stays in play, behind every readable one
//	          (unknown ≠ broke). Nil KeyProvider under expiry makes every
//	          candidate unreadable, i.e. expiry degenerates to input order;
//	          that is a caller bug Select does not paper over with an error.
//	SessionKey   the rendezvous key (AffinitySession only).
//	OnAttempt optional observer called after every attempt with the
//	          candidate and its error (nil on success). TS: onAttempt —
//	          cooldown bookkeeping, usage counting and logging ride on it
//	          at the call sites; the engine only reports.
type Selector struct {
	Order       Order
	Degrade     DegradeSet
	Affinity    Affinity
	KeyProvider func(Candidate) (float64, bool)
	// Pinned, expiry order only: reports the candidate that leads right
	// now (TS orderByBalance pinned-first tier). A pinned candidate is
	// picked before every other untried one regardless of its expiry key;
	// ties keep input order. Nil = no pin tier.
	Pinned     func(Candidate) bool
	SessionKey string
	OnAttempt  func(Candidate, error)
}

// Select tries candidates in the Selector's order until one answers or the
// Degrade axis says stop. run executes one candidate; its returned error is
// classified by Classify (the FailureKind tag it carries).
//
// Contract (scheme §5.1, four articles):
//
//  1. Degrade: a failure whose kind is in sel.Degrade moves to the next
//     candidate; a failure outside the set is thrown as-is and no next
//     candidate is tried. Two engine rules bound the set from outside:
//     client-gone (FailureClientGone tag or ErrClientGone) NEVER degrades,
//     under any set — the caller is gone, there is nobody left to answer
//     (TS: ClientGoneError excluded by the aggregate predicate at the root,
//     never degradable at the platform level either). And an UNTAGGED
//     failure (no FailureKind in its chain) degrades only under
//     RootDegradeAll — the TS root route's "no degradable rule ⇒ every
//     error moves on" made an explicit set; under any subset set an
//     untagged error stays (the caller that wants the platform judgement
//     tags its errors — see Classify/FailureError). TS correspondence:
//     selection.ts's degradable predicate, with the two levels' presets
//     as RootDegradeAll / PlatformAccountOnly. An empty Degrade set means
//     PlatformNoBalanceOnly under the expiry order (TS expiry_first's
//     insufficient hook) and nothing-degrades under every other order
//     (TS single).
//  2. Expiry is a functional order: before each pick the untried candidates
//     are re-ranked by KeyProvider and the best is taken; tried candidates
//     are excluded by identity of attempt, never retried. A candidate whose
//     key reads ok=false is not excluded — it ranks behind every readable
//     one (read-unknown ≠ broke). TS: nextByBalance's fresh scan over the
//     untried remainder + orderByBalance's unknown-included ranking.
//  3. Rendezvous orders by weighted HRW on the session key (score =
//     weight / -ln(u) over sha256(key‖0‖id), descending; weight <= 0
//     excluded — the TS balance mechanism carried over whole, see
//     order.go). The empty-key behaviour rides on Affinity: session ⇒
//     ErrEmptySessionKey before any run; off (or "") ⇒ rendezvous
//     degrades to priority order.
//  4. single (TS) IS an Order value here (OrderSingle, "single"): the
//     heaviest candidate only — byWeight, truncated to one — every
//     failure thrown as-is, whatever the Degrade axis says (TS single
//     ignores degradable: "single 下 Degrade 不生效"). Success returns
//     the heaviest candidate's answer; no second candidate is ever
//     reached. Priority with an empty Degrade set reaches the same
//     outcome for its first candidate, but OrderSingle says it plainly.
//
// Ordering per Order value:
//
//	priority / fallback  byWeight order, computed once (TS byWeight;
//	                     platform byOrder is the same rule).
//	rendezvous           rendezvousOrder (or byWeight when Affinity is off
//	                     and the key is empty).
//	expiry               expiryNext re-rank before every pick.
//	weighted-rr          ErrNotImplemented (reserved, TODO stub).
//
// Caller cancellation: Select takes no context (dispatch-fixed signature);
// a run that fails because the caller hung up tags its error
// FailureClientGone, which no preset degrades on — the same never-degrade
// verdict TS gives ClientGoneError at either level.
//
// Errors: on success Select returns run's value. On failure it returns the
// last candidate's error as-is (tagged or not) — the engine never
// synthesizes a client-facing error; shaping (status, hint, picked-most-
// informative) stays with the TS callers' failure hooks at their own
// layers. Empty candidate list (or an all-filtered rendezvous) returns
// ErrNoCandidate. Unknown Order returns ErrUnknownOrder; OrderWeightedRR
// returns ErrNotImplemented; AffinitySession + rendezvous + empty key
// returns ErrEmptySessionKey. None of these run any candidate.
//
// Reserved / not in this shape (explicit, per dispatch): single as an
// Order value (see 4); weighted-rr sequencing; the expiry "pinned first"
// tier (pins.ts state — a caller that pins passes its candidate first or
// shapes KeyProvider accordingly); SelectionStop/in-flight-stop (the
// headers-sent case is the caller's run, which fails with its own tagged
// error); the failure-shaping hook (failureOf); account-level pre-checks
// (cooling/spent/credential_unknown gates in engine.ts underPolicy before
// candidates exist).
func Select[T any](candidates []Candidate, sel Selector, run func(Candidate) (T, error)) (T, error) {
	var zero T
	if run == nil {
		return zero, errors.New("routing: run is nil")
	}
	switch sel.Order {
	case OrderPriority, OrderFallback, OrderRendezvous, OrderExpiry, OrderSingle:
		// implemented below (Balance ≡ Rendezvous, ExpiryFirst ≡ Expiry)
	case OrderWeightedRR:
		// TODO(weighted-rr): weighted round-robin sequencing. Reserved by
		// the dispatch; do not degrade to another order silently.
		return zero, ErrNotImplemented
	default:
		return zero, fmt.Errorf("%w: %q", ErrUnknownOrder, string(sel.Order))
	}

	// Affinity gate for rendezvous: session affinity (explicit, carried on
	// the Affinity value, or by zero value) with an empty resolved key is
	// refused before any candidate runs (TS aggregate.ts 400). AffinityOff
	// degrades rendezvous to priority and asks no key.
	useRendezvous := sel.Order == OrderRendezvous || sel.Order == OrderBalance
	sessionKey, sessionAffinity := sessionKeyOf(sel)
	if useRendezvous && sessionAffinity && sessionKey == "" {
		return zero, ErrEmptySessionKey
	}

	notify := func(c Candidate, err error) {
		if sel.OnAttempt != nil {
			sel.OnAttempt(c, err)
		}
	}

	// single: the heaviest candidate only, Degrade ignored (contract 4).
	if sel.Order == OrderSingle {
		only, ok := Heaviest(candidates)
		if !ok {
			return zero, ErrNoCandidate
		}
		value, err := run(only)
		notify(only, err)
		if err != nil {
			return zero, err
		}
		return value, nil
	}

	// Expiry is a functional order: it cannot be materialised once, because
	// the ranking is re-read before every pick. The loop below drives it
	// through expiryNext over the untried remainder.
	if sel.Order == OrderExpiry || sel.Order == OrderExpiryFirst {
		key := sel.KeyProvider
		if key == nil {
			// No provider: fall back to weight order (heaviest first,
			// stable) re-read every pick, so expiry without a provider
			// still moves on only on no-balance (empty Degrade default).
			key = func(c Candidate) (float64, bool) { return float64(-c.Weight), true }
		}
		untried := append([]Candidate(nil), candidates...)
		var lastErr error
		for len(untried) > 0 {
			var next Candidate
			var picked bool
			if sel.Pinned != nil {
				for _, c := range untried {
					if sel.Pinned(c) {
						next, picked = c, true
						break
					}
				}
			}
			if !picked {
				next, picked = expiryNext(key, untried)
			}
			if !picked {
				break
			}
			idx := -1
			for i, c := range untried {
				if c.ID == next.ID && c.Weight == next.Weight {
					idx = i
					break
				}
			}
			if idx < 0 {
				break
			}
			untried = append(untried[:idx], untried[idx+1:]...)
			value, err := run(next)
			notify(next, err)
			if err == nil {
				return value, nil
			}
			lastErr = err
			if !degrades(sel, err) {
				return zero, err
			}
		}
		if lastErr != nil {
			return zero, lastErr
		}
		return zero, ErrNoCandidate
	}

	ordered := orderedCandidates(candidates, sel, useRendezvous)
	if len(ordered) == 0 {
		return zero, ErrNoCandidate
	}

	var lastErr error
	for _, c := range ordered {
		value, err := run(c)
		notify(c, err)
		if err == nil {
			return value, nil
		}
		lastErr = err
		if !degrades(sel, err) {
			return zero, err
		}
	}
	return zero, lastErr
}

// orderedCandidates materialises the static orders. Expiry never reaches
// here (it is driven functionally in Select); rendezvous runs only under
// session affinity with a resolved key, otherwise (AffinityOff) it
// degrades to priority order.
func orderedCandidates(candidates []Candidate, sel Selector, useRendezvous bool) []Candidate {
	// Rendezvous runs only under session affinity (explicit or zero-value)
	// with a non-empty resolved key. AffinityOff degrades rendezvous to
	// priority order and the key means nothing — including when a key
	// happens to be present on SessionKey.
	if useRendezvous {
		if key, session := sessionKeyOf(sel); session && key != "" {
			return rendezvousOrder(candidates, key)
		}
	}
	return byWeight(candidates)
}

// degrades reports whether err moves the selection on to the next
// candidate. Engine rules, in order:
//  1. client-gone never degrades (FailureClientGone tag or ErrClientGone),
//     under any DegradeSet including RootDegradeAll.
//  2. An untagged error degrades only under RootDegradeAll (the TS root
//     "no rule ⇒ every error moves on" made explicit); under any subset
//     set — including the empty set — it stays. (TS root's client-gone
//     exclusion rides on rule 1, so the root predicate is reproduced
//     exactly: everything except client-gone moves on.)
//  3. A tagged error degrades iff its kind is in the set. An empty set
//     under the expiry order means PlatformNoBalanceOnly (TS
//     expiry_first's insufficient hook); under other orders it means
//     nothing degrades (TS single's Degrade-ignored outcome).
func degrades(sel Selector, err error) bool {
	if IsClientGone(err) {
		return false
	}
	kind, ok := Classify(err)
	if !ok {
		return isRootAll(sel)
	}
	set := sel.Degrade
	if len(set) == 0 && (sel.Order == OrderExpiry || sel.Order == OrderExpiryFirst) {
		set = PlatformNoBalanceOnly
	}
	return set.Contains(kind)
}

// isRootAll reports whether the selector's Degrade set is the root preset
// (DegradeAllFailures ≡ RootDegradeAll): every FailureKind except
// client-gone, which rule 1 above bars anyway.
func isRootAll(sel Selector) bool {
	return len(sel.Degrade) == len(RootDegradeAll) && sel.Degrade.Contains(FailureRequest) && sel.Degrade.Contains(FailureNetwork)
}

// Heaviest returns the heaviest candidate (stable: the first of the
// heaviest), for callers composing TS single semantics (OrderPriority with
// exactly this one candidate). ok is false for an empty list. TS: the
// `only = candidates[0]` after byWeight in selection.ts single.
func Heaviest(candidates []Candidate) (Candidate, bool) {
	if len(candidates) == 0 {
		return Candidate{}, false
	}
	return byWeight(candidates)[0], true
}
