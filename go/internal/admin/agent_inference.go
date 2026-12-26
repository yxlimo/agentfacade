package admin

// agent_inference.go — the agentchat-facing adapter over
// testAccountInference (inference.go). The chat model names a platform and
// an account, never a stored credential value: this adapter proves the
// account belongs to that platform, picks the credential the probe will
// use (the named one, or the account's unique inference=true slot), and
// then runs the same probe the panel's button runs. Validation failures
// answer an ok=false result like the RPC body does; only a missing store
// face is a Go error, because then no account can be checked at all.
// Nothing here logs the prompt, the reply or any credential value.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"
)

// AgentAccountInferenceRequest is the account_test_inference input: the
// platform and account pin the target, credentialId optionally names one
// credential of that account, and model/prompt/effort ride along to the
// shared probe unchanged.
type AgentAccountInferenceRequest struct {
	PlatformID   string
	AccountID    string
	CredentialID string
	Model        string
	Prompt       string
	Effort       string
}

// AgentAccountInferenceResult mirrors the TestAccountInferenceResponse
// fields so the chat tool returns exactly what the panel face returns,
// plus the credential that was actually probed.
type AgentAccountInferenceResult struct {
	OK               bool    `json:"ok"`
	Message          string  `json:"message,omitempty"`
	Reply            string  `json:"reply,omitempty"`
	Model            string  `json:"model"`
	DurationMs       int64   `json:"durationMs"`
	PromptTokens     int64   `json:"promptTokens"`
	CompletionTokens int64   `json:"completionTokens"`
	TotalTokens      int64   `json:"totalTokens"`
	TokensPerSecond  float64 `json:"tokensPerSecond"`
	CheckedAt        int64   `json:"checkedAt"`
	CredentialID     string  `json:"credentialId,omitempty"`
}

// AgentTestAccountInference validates platform/account ownership, selects
// the inference credential, and delegates to testAccountInference.
func (s *service) AgentTestAccountInference(
	ctx context.Context,
	in AgentAccountInferenceRequest,
) (AgentAccountInferenceResult, error) {
	platformID := strings.TrimSpace(in.PlatformID)
	accountID := strings.TrimSpace(in.AccountID)
	model := strings.TrimSpace(in.Model)
	credentialID := strings.TrimSpace(in.CredentialID)

	fail := func(msg string) (AgentAccountInferenceResult, error) {
		return AgentAccountInferenceResult{
			OK: false, Message: msg, Model: model,
			CheckedAt: time.Now().UnixMilli(), CredentialID: credentialID,
		}, nil
	}

	if accountID == "" {
		return fail("account_id is required")
	}
	if platformID == "" {
		return fail("platform_id is required")
	}

	st := s.accountStoreOf()
	if st == nil {
		return AgentAccountInferenceResult{}, connect.NewError(connect.CodeUnimplemented, errors.New("admin: account store not wired"))
	}

	row, found, err := st.GetProvider(ctx, accountID)
	if err != nil {
		return AgentAccountInferenceResult{}, err
	}
	if !found {
		return fail(fmt.Sprintf("account %s not found", accountID))
	}
	// Ownership is the row's own platform word: a chat caller naming one
	// platform must never probe an account that lives under another.
	if row.Platform != platformID {
		return fail(fmt.Sprintf("account %s does not belong to platform %s", accountID, platformID))
	}

	creds, err := s.accountCredentials(ctx, st, row)
	if err != nil {
		return fail("could not read the account credentials")
	}
	values := scrubValuesOf(ctx, st, creds)
	scrubbedFail := func(msg string) (AgentAccountInferenceResult, error) {
		return fail(scrubCredentialText(msg, values))
	}

	if credentialID != "" {
		// The named credential must parse and belong to this account
		// before any probe runs, so one account's key is never sent
		// under another account's name.
		ref, ok := parseCredentialID(credentialID)
		if !ok {
			return scrubbedFail(fmt.Sprintf("credential %s is not recognised", credentialID))
		}
		if ref.AccountID != accountID {
			return scrubbedFail(fmt.Sprintf("credential %s does not belong to account %s", credentialID, accountID))
		}
	} else {
		// Default selection is only honest when exactly one slot is
		// marked inference; guessing between several would probe a
		// credential the caller never chose.
		var inferenceIDs []string
		for _, c := range creds {
			if c.Inference {
				inferenceIDs = append(inferenceIDs, c.ID)
			}
		}
		switch len(inferenceIDs) {
		case 0:
			return scrubbedFail(fmt.Sprintf("account %s has no inference credential", accountID))
		case 1:
			credentialID = inferenceIDs[0]
		default:
			return scrubbedFail(fmt.Sprintf("account %s has %d inference credentials; specify credential_id", accountID, len(inferenceIDs)))
		}
	}

	resp := s.testAccountInference(ctx, credentialID, model, in.Prompt, strings.TrimSpace(in.Effort))
	return AgentAccountInferenceResult{
		OK:               resp.GetOk(),
		Message:          resp.GetMessage(),
		Reply:            resp.GetReply(),
		Model:            resp.GetModel(),
		DurationMs:       resp.GetDurationMs(),
		PromptTokens:     resp.GetPromptTokens(),
		CompletionTokens: resp.GetCompletionTokens(),
		TotalTokens:      resp.GetTotalTokens(),
		TokensPerSecond:  resp.GetTokensPerSecond(),
		CheckedAt:        resp.GetCheckedAt(),
		CredentialID:     credentialID,
	}, nil
}
