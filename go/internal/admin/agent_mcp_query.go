package admin

import (
	"context"
	"encoding/json"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
)

const (
	agentQueryLimitDefault = 20
	agentQueryLimitMax     = 100
	agentQueryModelCap     = 50
)

// clampAgentQueryLimit gives every model-visible query tool a bounded default
// and hard ceiling so a large database can never be dumped wholesale.
func clampAgentQueryLimit(limit int) int {
	if limit <= 0 {
		return agentQueryLimitDefault
	}
	if limit > agentQueryLimitMax {
		return agentQueryLimitMax
	}
	return limit
}

func agentQueryContains(haystack, needle string) bool {
	return needle == "" || strings.Contains(strings.ToLower(haystack), needle)
}

func agentQueryValues(ctx context.Context, s *service) []string {
	st := s.accountStoreOf()
	if st == nil {
		return nil
	}
	rows, err := st.ListSecrets(ctx, "")
	if err != nil {
		return nil
	}
	var values []string
	for _, row := range rows {
		collectJSONStringValues(json.RawMessage(row.Data), &values)
	}
	return values
}

// AgentListPlatforms builds the bounded platform+catalogue answer from the
// same ListUpstreams projection the panel reads, so state and model lists are
// never guessed. query filters platform id/label/kind and model ids; limit
// caps both the number of platforms and the models carried per platform.
func (s *service) AgentListPlatforms(ctx context.Context, query string, limit int) ([]AgentPlatformView, error) {
	resp, err := s.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	lim := clampAgentQueryLimit(limit)
	modelCap := lim
	if modelCap > agentQueryModelCap {
		modelCap = agentQueryModelCap
	}
	out := make([]AgentPlatformView, 0)
	for _, up := range resp.Msg.GetUpstreams() {
		platformHit := agentQueryContains(up.GetId(), q) ||
			agentQueryContains(up.GetLabel(), q) ||
			agentQueryContains(up.GetKind(), q)
		models := make([]string, 0)
		include := platformHit
		for _, model := range up.GetModels() {
			if len(models) >= modelCap {
				break
			}
			if agentQueryContains(model, q) {
				models = append(models, model)
				if !platformHit {
					include = true
				}
			}
		}
		if !include {
			continue
		}
		modelCount := int(up.GetModelCount())
		if modelCount == 0 {
			modelCount = len(up.GetModels())
		}
		out = append(out, AgentPlatformView{
			PrimaryID:  up.GetPrimaryId(),
			ID:         up.GetId(),
			Label:      up.GetLabel(),
			Kind:       up.GetKind(),
			Enabled:    up.GetEnabled(),
			State:      upstreamStateName(up.GetState()),
			Models:     models,
			ModelCount: modelCount,
		})
		if len(out) >= lim {
			break
		}
	}
	return out, nil
}

// AgentListUpstreamErrors reuses the admin grouped error statistics (window,
// status, normalized messages) and adds case-insensitive substring filtering
// on upstream/model/message with a bounded result set for model consumers.
func (s *service) AgentListUpstreamErrors(ctx context.Context, query string, limit int, window string, status int32) (AgentUpstreamErrorListView, error) {
	q := strings.ToLower(strings.TrimSpace(query))
	lim := clampAgentQueryLimit(limit)
	// Query filtering runs over paged admin groups so a match past the first
	// page is not silently dropped; the page cap keeps the work bounded.
	all := make([]*adminv1.UpstreamErrorGroup, 0)
	var byStatus map[int32]int64
	for offset := int32(0); offset < 5*upstreamErrorLimitMax; {
		resp, err := s.ListUpstreamErrors(ctx, connect.NewRequest(&adminv1.ListUpstreamErrorsRequest{
			Window:         window,
			Limit:          int32(upstreamErrorLimitMax),
			Offset:         offset,
			UpstreamStatus: status,
		}))
		if err != nil {
			return AgentUpstreamErrorListView{}, err
		}
		if byStatus == nil {
			byStatus = make(map[int32]int64, len(resp.Msg.GetByStatus()))
			for _, t := range resp.Msg.GetByStatus() {
				byStatus[t.GetUpstreamStatus()] = t.GetCount()
			}
		}
		groups := resp.Msg.GetGroups()
		all = append(all, groups...)
		if len(groups) < upstreamErrorLimitMax {
			break
		}
		offset += upstreamErrorLimitMax
	}
	values := agentQueryValues(ctx, s)
	groups := make([]AgentUpstreamErrorGroupView, 0)
	for _, r := range all {
		message := scrubCredentialText(r.GetMessage(), values)
		if !agentQueryContains(r.GetUpstreamId(), q) &&
			!agentQueryContains(r.GetModel(), q) &&
			!agentQueryContains(message, q) {
			continue
		}
		groups = append(groups, AgentUpstreamErrorGroupView{
			UpstreamID:     r.GetUpstreamId(),
			Model:          r.GetModel(),
			UpstreamStatus: r.GetUpstreamStatus(),
			Message:        message,
			Count:          r.GetCount(),
			FirstTs:        r.GetFirstTs(),
			LastTs:         r.GetLastTs(),
		})
		if len(groups) >= lim {
			break
		}
	}
	return AgentUpstreamErrorListView{
		Groups:   groups,
		Total:    int64(len(groups)),
		ByStatus: byStatus,
	}, nil
}
