package pipeline

// schedule.go — time-rotation matching for the schedule root strategy and
// the shared HH:MM validation the admin save path uses. The window is
// start-inclusive and end-exclusive in local time; start > end crosses
// midnight, and the after-midnight part belongs to the previous weekday
// because the window opened on that day.

import (
	"fmt"
	"strings"
	"time"

	"agentfacade/internal/store"
)

// MaxNestDepth bounds nested published-model expansion: a chain longer
// than this many nested hops is refused at save time and cut at resolve
// time so corrupt rows can never recurse forever.
const MaxNestDepth = 8

// ParseHHMM parses a strict HH:MM wall-clock time into minutes since
// midnight. Two digits per part are required so stored values stay
// unambiguous in the panel and in logs.
func ParseHHMM(s string) (int, bool) {
	s = strings.TrimSpace(s)
	if len(s) != 5 || s[2] != ':' {
		return 0, false
	}
	for i, c := range s {
		if i == 2 {
			continue
		}
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	hh := int(s[0]-'0')*10 + int(s[1]-'0')
	mm := int(s[3]-'0')*10 + int(s[4]-'0')
	if hh > 23 || mm > 59 {
		return 0, false
	}
	return hh*60 + mm, true
}

// ValidateScheduleRule reports why a rule cannot be saved, or "" when it
// can. Target validity (platform vs nested, unknown child) is the admin
// layer's job because only it can see the model catalogue.
func ValidateScheduleRule(r store.AggregateScheduleRuleRow) string {
	start, ok := ParseHHMM(r.Start)
	if !ok {
		return fmt.Sprintf("start %q is not HH:MM", r.Start)
	}
	end, ok := ParseHHMM(r.End)
	if !ok {
		return fmt.Sprintf("end %q is not HH:MM", r.End)
	}
	if start == end {
		return fmt.Sprintf("start %q equals end %q", r.Start, r.End)
	}
	seen := map[int]bool{}
	for _, d := range r.Weekdays {
		if d < 0 || d > 6 {
			return fmt.Sprintf("weekday %d is out of 0..6", d)
		}
		if seen[d] {
			return fmt.Sprintf("weekday %d is listed twice", d)
		}
		seen[d] = true
	}
	return ""
}

// ScheduleRuleMatches reports whether rule's window covers now, judged in
// now's own location (the gateway's local time at resolve).
func ScheduleRuleMatches(r store.AggregateScheduleRuleRow, now time.Time) bool {
	start, ok1 := ParseHHMM(r.Start)
	end, ok2 := ParseHHMM(r.End)
	if !ok1 || !ok2 || start == end {
		return false
	}
	mins := now.Hour()*60 + now.Minute()
	var weekday time.Weekday
	if start < end {
		if mins < start || mins >= end {
			return false
		}
		weekday = now.Weekday()
	} else {
		// Cross-midnight window: [start, 24:00) today or [00:00, end)
		// belonging to the day the window opened.
		if mins >= start {
			weekday = now.Weekday()
		} else if mins < end {
			weekday = now.Add(-24 * time.Hour).Weekday()
		} else {
			return false
		}
	}
	if len(r.Weekdays) == 0 {
		return true
	}
	for _, d := range r.Weekdays {
		if d >= 0 && d%7 == int(weekday) {
			return true
		}
	}
	return false
}

// SelectScheduleTarget picks the first matching rule's target in order,
// or the fallback when nothing matches. matched=false with a non-nil
// fallback means the fallback carried the pick.
func SelectScheduleTarget(rules []store.AggregateScheduleRuleRow, fallback *store.AggregateTargetRow, now time.Time) (target store.AggregateTargetRow, matched bool, ok bool) {
	for _, r := range rules {
		if ScheduleRuleMatches(r, now) {
			return r.Target, true, true
		}
	}
	if fallback != nil {
		return *fallback, false, true
	}
	return store.AggregateTargetRow{}, false, false
}

// SelectAvailableScheduleTarget picks the first matching rule whose
// target is available, then the fallback when it is available. A nil
// available predicate accepts every target. matched=false with a
// non-nil fallback means the fallback carried the pick
func SelectAvailableScheduleTarget(rules []store.AggregateScheduleRuleRow, fallback *store.AggregateTargetRow, now time.Time, available func(store.AggregateTargetRow) bool) (target store.AggregateTargetRow, matched bool, ok bool) {
	accept := func(t store.AggregateTargetRow) bool {
		return available == nil || available(t)
	}
	for _, r := range rules {
		if ScheduleRuleMatches(r, now) && accept(r.Target) {
			return r.Target, true, true
		}
	}
	if fallback != nil && accept(*fallback) {
		return *fallback, false, true
	}
	return store.AggregateTargetRow{}, false, false
}
