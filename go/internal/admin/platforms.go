package admin

// platforms.go — the platform write face of AdminService (收尾单):
// AddPlatform / UpdatePlatform / DeletePlatform / RefreshPlatformModels /
// ListProviderKinds / ListPlatformKinds / SetPlatformPolicy.
//
// Semantics follow the TS platform surface:
//   - lib/platform/open-platforms.ts — createOpenPlatform /
//     updateOpenPlatform / deleteOpenPlatform (+ checkId/checkKind/
//     checkBaseUrl/normalizeBaseUrl) and the stored models JSON shape.
//   - lib/upstream/platform-catalog.ts — PLATFORM_KIND_OPTIONS (the three
//     dialect kinds), SIMULATED_CLIENTS presets, platformCategoryOfKind.
//   - lib/system/header-templates.ts — validateHeaderTemplates /
//     parseStoredHeaders / serializeHeaders + caps (20 / 200).
//   - lib/admin/service/platforms.ts — RPC shapes: Add/Update/Delete are
//     Connect-error methods (no ok/message cells); SetPlatformPolicy is
//     ok/message. Delete cascades accounts, policy, overrides, session
//     map and keeps aggregate targets pointing at the dead platform
//     (they read "platform disabled" — never invent new rules).
//   - lib/admin/policy.ts — policy enum ↔ stored word, error text.
//   - lib/platform/platforms.ts setPlatformPolicy — the support table:
//     a one-account platform only takes "single". The Go face has no
//     per-kind policy registry yet (kinds order), so the support check
//     is: unknown platform words (UNSPECIFIED / out of enum) reject;
//     known platforms accept all three (TS narrows per-kind; recorded
//     deviation below).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// platformStore is the store face the platform RPCs forward to.
// *store.Store satisfies it.
type platformStore interface {
	ListPlatforms(ctx context.Context) ([]store.PlatformRow, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	GetPlatformByID(ctx context.Context, id int64) (store.PlatformRow, bool, error)
	GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
	InsertPlatform(ctx context.Context, r store.PlatformRow) error
	ClaimPlatformPlugin(ctx context.Context, platformID, pluginID string) error
	UpdatePlatformRow(ctx context.Context, r store.PlatformRow) error
	RenamePlatform(ctx context.Context, primaryID int64, r store.PlatformRow) error
	UpdatePlatformModels(ctx context.Context, id, models string, updatedAt time.Time) error
	DeletePlatformRow(ctx context.Context, id string) (bool, error)
	SetPlatformPolicy(ctx context.Context, platform, policy string) error
	GetPlatformPolicy(ctx context.Context, platform string) (string, error)
	DeletePlatformPolicy(ctx context.Context, platform string) error
	DeleteOverridesByPlatform(ctx context.Context, platformID string) (int, error)
	DeleteSessionMapByUpstream(ctx context.Context, upstream string) (int, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	DeleteProviderRow(ctx context.Context, id string) (bool, error)
	DeleteProviderCredentials(ctx context.Context, id string) (int, error)
	DeleteCooldown(ctx context.Context, providerID string) error
	ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
}

func (s *service) platformStoreOf() platformStore {
	st, ok := s.deps.Providers.(platformStore)
	if !ok {
		return nil
	}
	return st
}

// ── machine codes (lib/admin/error-codes.ts ADMIN_ERRORS) ──

const (
	codePlatformIDMissing           = "PLATFORM_ID_MISSING"             // InvalidArgument
	codePlatformIDInvalid           = "PLATFORM_ID_INVALID"             // InvalidArgument
	codePlatformIDReserved          = "PLATFORM_ID_RESERVED"            // InvalidArgument
	codePlatformIDTakenByAccount    = "PLATFORM_ID_TAKEN_BY_ACCOUNT"    // AlreadyExists
	codePlatformIDNotPreset         = "PLATFORM_ID_NOT_PRESET"          // InvalidArgument
	codePlatformIDFixed             = "PLATFORM_ID_FIXED"               // InvalidArgument
	codePlatformAlreadyExists       = "PLATFORM_ALREADY_EXISTS"         // AlreadyExists
	codePlatformLabelMissing        = "PLATFORM_LABEL_MISSING"          // InvalidArgument
	codePlatformBaseURLMissing      = "PLATFORM_BASE_URL_MISSING"       // InvalidArgument
	codePlatformBaseURLInvalid      = "PLATFORM_BASE_URL_INVALID"       // InvalidArgument
	codePlatformKindUnknown         = "PLATFORM_KIND_UNKNOWN"           // InvalidArgument
	codePlatformKindNotCreatable    = "PLATFORM_KIND_NOT_CREATABLE"     // FailedPrecondition
	codePlatformKindFixed           = "PLATFORM_KIND_FIXED"             // FailedPrecondition
	codePlatformKindInvalid         = "PLATFORM_KIND_INVALID"           // InvalidArgument
	codePlatformBaseInUse           = "PLATFORM_BASE_IN_USE"            // FailedPrecondition
	codePlatformNotFound            = "PLATFORM_NOT_FOUND"              // NotFound
	codePlatformWriteFailed         = "PLATFORM_WRITE_FAILED"           // Internal
	codePlatformHeadersInvalid      = "PLATFORM_HEADERS_INVALID"        // InvalidArgument
	codePlatformHeadersTooMany      = "PLATFORM_HEADERS_TOO_MANY"       // InvalidArgument
	codePlatformHeadersNameEmpty    = "PLATFORM_HEADERS_NAME_EMPTY"     // InvalidArgument
	codePlatformHeadersNameInvalid  = "PLATFORM_HEADERS_NAME_INVALID"   // InvalidArgument
	codePlatformHeadersValueEmpty   = "PLATFORM_HEADERS_VALUE_EMPTY"    // InvalidArgument
	codePlatformHeadersValueInvalid = "PLATFORM_HEADERS_VALUE_INVALID"  // InvalidArgument
	codePlatformHeadersValueTooLong = "PLATFORM_HEADERS_VALUE_TOO_LONG" // InvalidArgument
)

func platErr(codeName string, cc connect.Code, detail string) error {
	return adminErr(codeName, cc, detail)
}

// ── kind catalog (platform-catalog.ts) ──

const openPlatformKindName = "api" // the open api platform kind word

var reservedPlatformIDs = map[string]bool{
	"v1": true, "admin": true, "health": true, "healthz": true, "metrics": true,
}

// ── header templates (header-templates.ts) ──

const (
	maxHeaderTemplates     = 20
	maxHeaderTemplateValue = 200
	headerTokenSpecials    = "!#$%&'*+-.^_`|~"
)

func isHeaderToken(name string) bool {
	if name == "" {
		return false
	}
	for _, c := range name {
		ok := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			strings.ContainsRune(headerTokenSpecials, c)
		if !ok {
			return false
		}
	}
	return true
}

type headerTemplate struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// validateHeaderTemplates mirrors TS validateHeaderTemplates over the
// wire shape (entries already decoded). Errors carry the machine code
// and the TS sentence ("第 N 条…").
func validateHeaderTemplates(in []*adminv1.HeaderTemplate) ([]headerTemplate, error) {
	if len(in) > maxHeaderTemplates {
		return nil, platErr(codePlatformHeadersTooMany, connect.CodeInvalidArgument,
			fmt.Sprintf("头模板最多 %d 条，当前 %d 条", maxHeaderTemplates, len(in)))
	}
	out := make([]headerTemplate, 0, len(in))
	for i, t := range in {
		at := i + 1
		if t == nil {
			return nil, platErr(codePlatformHeadersInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板不是对象", at))
		}
		name := t.GetName()
		if name == "" {
			return nil, platErr(codePlatformHeadersNameEmpty, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板的名字为空", at))
		}
		if !isHeaderToken(name) {
			return nil, platErr(codePlatformHeadersNameInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板的名字「%s」不是合法的 RFC 7230 token（不能有空格、冒号或中文）", at, name))
		}
		v := t.GetValue()
		if v == "" {
			return nil, platErr(codePlatformHeadersValueEmpty, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板（%s）的值为空", at, name))
		}
		if strings.ContainsAny(v, "\r\n") {
			return nil, platErr(codePlatformHeadersValueInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板（%s）的值含换行符", at, name))
		}
		if len([]rune(v)) > maxHeaderTemplateValue {
			return nil, platErr(codePlatformHeadersValueTooLong, connect.CodeInvalidArgument,
				fmt.Sprintf("第 %d 条头模板（%s）的值超过 %d 字符", at, name, maxHeaderTemplateValue))
		}
		out = append(out, headerTemplate{Name: name, Value: v})
	}
	return out, nil
}

// serializeHeaders is TS serializeHeaders (JSON array; empty → "[]").
func serializeHeaders(ts []headerTemplate) string {
	if ts == nil {
		ts = []headerTemplate{}
	}
	b, err := json.Marshal(ts)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// parseStoredHeaders is TS parseStoredHeaders: broken data reads empty.
func parseStoredHeaders(raw string) []headerTemplate {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var arr []headerTemplate
	if err := json.Unmarshal([]byte(raw), &arr); err != nil {
		// TS also tolerates a single object; a broken row reads as no
		// templates either way — keep the empty read.
		return nil
	}
	out := make([]headerTemplate, 0, len(arr))
	for _, t := range arr {
		if t.Name != "" {
			out = append(out, t)
		}
	}
	return out
}

// ── stored models JSON (open-platforms.ts modelsJson/parseModels) ──

type platformModelsJSON struct {
	Items     []string               `json:"items"`
	Traits    map[string]modelTraits `json:"traits"`
	FetchedAt int64                  `json:"fetchedAt"`
}

// modelTraits is TS ModelTraits: every field optional, only upstream-
// reported numbers are written. Kept loose (map) here because the
// refresh path stores what the upstream reported verbatim.
type modelTraits map[string]any

func emptyModelsJSON() string {
	b, _ := json.Marshal(platformModelsJSON{Items: []string{}, Traits: map[string]modelTraits{}, FetchedAt: 0})
	return string(b)
}

func parsePlatformModels(raw string) platformModelsJSON {
	empty := platformModelsJSON{Items: []string{}, Traits: map[string]modelTraits{}, FetchedAt: 0}
	if strings.TrimSpace(raw) == "" {
		return empty
	}
	// Early rows stored a bare string array.
	var arr []string
	if err := json.Unmarshal([]byte(raw), &arr); err == nil {
		return platformModelsJSON{Items: normalizeModelNames(arr), Traits: map[string]modelTraits{}, FetchedAt: 0}
	}
	var obj platformModelsJSON
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return empty
	}
	obj.Items = normalizeModelNames(obj.Items)
	if obj.Traits == nil {
		obj.Traits = map[string]modelTraits{}
	}
	return obj
}

func normalizeModelNames(items []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, raw := range items {
		name := strings.TrimSpace(raw)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

func platformToProto(r store.PlatformRow) *adminv1.OpenPlatform {
	models := parsePlatformModels(r.Models)
	out := &adminv1.OpenPlatform{
		Id:                r.RouteAddress,
		PrimaryId:         r.ID,
		Label:             r.Label,
		BaseUrl:           r.BaseURL,
		Models:            append([]string(nil), models.Items...),
		ModelsFetchedAtMs: models.FetchedAt,
		Kind:              r.Kind,
		Bases:             r.Bases,
		DefaultProtocol:   r.DefaultProtocol,
		Enabled:           r.Enabled,
	}
	for _, t := range parseStoredHeaders(r.Headers) {
		out.Headers = append(out.Headers, &adminv1.HeaderTemplate{Name: t.Name, Value: t.Value})
	}
	return out
}

// ── id / base-url / kind checks (open-platforms.ts) ──

func checkPlatformID(ctx context.Context, st platformStore, id string) error {
	if id == "" {
		return platErr(codePlatformIDMissing, connect.CodeInvalidArgument, "platform id is empty")
	}
	if !validPlatformID(id) {
		return platErr(codePlatformIDInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("platform id %s is not [a-z0-9][a-z0-9-]{0,30}", id))
	}
	if reservedPlatformIDs[id] {
		return platErr(codePlatformIDReserved, connect.CodeInvalidArgument,
			fmt.Sprintf("platform id %s is reserved by the gateway", id))
	}
	if _, found, err := st.GetProvider(ctx, id); err != nil {
		return connect.NewError(connect.CodeInternal, err)
	} else if found {
		return platErr(codePlatformIDTakenByAccount, connect.CodeAlreadyExists,
			fmt.Sprintf("platform id %s is an account id", id))
	}
	return nil
}

func validPlatformID(id string) bool {
	if len(id) < 1 || len(id) > 31 {
		return false
	}
	for i, c := range id {
		ok := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || (i > 0 && c == '-')
		if !ok {
			return false
		}
	}
	return true
}

func checkBaseURL(value string) error {
	if value == "" {
		return platErr(codePlatformBaseURLMissing, connect.CodeInvalidArgument, "base url is empty")
	}
	u, err := url.Parse(value)
	if err != nil {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("base url %s is not a url", value))
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("base url %s is not http(s)", value))
	}
	if u.Hostname() == "" {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("base url %s has no host", value))
	}
	return nil
}

// checkModelsURL validates an optional models_url: empty means "default
// behaviour" and is never an error; non-empty must be an absolute http(s)
// URL — the same shape checkBaseURL enforces, without its empty rejection.
func checkModelsURL(value string) error {
	if value == "" {
		return nil
	}
	u, err := url.Parse(value)
	if err != nil {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("models url %s is not a url", value))
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("models url %s is not http(s)", value))
	}
	if u.Hostname() == "" {
		return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("models url %s has no host", value))
	}
	return nil
}

// modelsURL resolves the model-list endpoint for one platform row: an
// explicit models_url replaces the whole endpoint (no appending); empty
// falls back to the default TrimRight(base, "/") + "/models".
func modelsURL(mURL, baseURL string) string {
	if strings.TrimSpace(mURL) != "" {
		return strings.TrimSpace(mURL)
	}
	return strings.TrimRight(baseURL, "/") + "/models"
}

// checkBases validates one protocol->base-url map for an api row:
// every protocol key names a non-empty protocol and every address is
// an http(s) URL. The at-least-one and default-in-bases rules live at
// the callers because plugin rows may legitimately carry no bases.
func validateBases(bases map[string]string) error {
	for proto, value := range bases {
		if strings.TrimSpace(proto) == "" {
			return platErr(codePlatformBaseURLInvalid, connect.CodeInvalidArgument, "protocol name is empty")
		}
		if err := checkBaseURL(strings.TrimSpace(value)); err != nil {
			return err
		}
	}
	return nil
}

// normalizeBases trims protocol keys and addresses into stored form.
func normalizeBases(bases map[string]string) map[string]string {
	out := map[string]string{}
	for proto, value := range bases {
		out[strings.TrimSpace(proto)] = strings.TrimRight(strings.TrimSpace(value), "/")
	}
	return out
}

func normalizeBaseURL(value string) string {
	return strings.TrimRight(value, "/")
}

// ── AddPlatform / UpdatePlatform / DeletePlatform ──

// AddPlatform creates one open-platform row (TS createOpenPlatform via
// service/platforms.ts addPlatform). Errors are Connect errors with
// machine codes; success answers the created platform.
func (s *service) AddPlatform(
	ctx context.Context,
	req *connect.Request[adminv1.AddPlatformRequest],
) (*connect.Response[adminv1.AddPlatformResponse], error) {
	st := s.platformStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: platform write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	if err := checkPlatformID(ctx, st, id); err != nil {
		return nil, err
	}
	if _, found, err := st.GetPlatformFull(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if found {
		return nil, platErr(codePlatformAlreadyExists, connect.CodeAlreadyExists,
			fmt.Sprintf("platform %s already exists", id))
	}
	// provider.platform is one shared text namespace across model
	// platforms and MCP servers, so a route_address must be unique in both
	if _, found, err := st.GetMcpServer(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if found {
		return nil, platErr(codePlatformAlreadyExists, connect.CodeAlreadyExists,
			fmt.Sprintf("platform %s already exists", id))
	}
	label := strings.TrimSpace(req.Msg.GetLabel())
	kind := strings.ToLower(strings.TrimSpace(req.Msg.GetKind()))
	if kind == "" {
		kind = openPlatformKindName
	}
	baseURL := strings.TrimSpace(req.Msg.GetBaseUrl())
	modelsURLVal := strings.TrimSpace(req.Msg.GetModelsUrl())
	bases := normalizeBases(req.Msg.GetBases())
	defaultProtocol := strings.TrimSpace(req.Msg.GetDefaultProtocol())
	pluginID := ""
	if kind == openPlatformKindName {
		if label == "" {
			return nil, platErr(codePlatformLabelMissing, connect.CodeInvalidArgument, "label is empty")
		}
		if len(bases) == 0 {
			return nil, platErr(codePlatformBaseURLMissing, connect.CodeInvalidArgument, "bases is empty: an api platform needs at least one protocol base")
		}
		if err := validateBases(bases); err != nil {
			return nil, err
		}
		if defaultProtocol == "" {
			return nil, platErr(codePlatformKindInvalid, connect.CodeInvalidArgument, "default_protocol is required and must name a bases key")
		}
		if _, ok := bases[defaultProtocol]; !ok {
			return nil, platErr(codePlatformKindInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("default_protocol %q is not in bases", defaultProtocol))
		}
		if err := checkModelsURL(modelsURLVal); err != nil {
			return nil, err
		}
		baseURL = bases[defaultProtocol]
	} else {
		// Plugin kind: the row must match an enabled plugin's declared
		// platform entry; label defaults from the owning plugin's top-level
		// label and base_url from the entry; both stay overridable per row.
		// route_address is independent of the kind, so one plugin can back
		// many rows.
		entry, ownerID, found := s.enabledPlatformEntry(kind)
		if !found {
			return nil, platErr(codePlatformKindNotCreatable, connect.CodeFailedPrecondition,
				fmt.Sprintf("kind %s matches no enabled plugin platform entry", kind))
		}
		pluginID = ownerID
		if label == "" {
			if m, ok := s.manifestForPluginID(ownerID); ok {
				label = strings.TrimSpace(m.DisplayLabel())
			}
		}
		if label == "" {
			return nil, platErr(codePlatformLabelMissing, connect.CodeInvalidArgument, "label is empty")
		}
		if baseURL == "" {
			baseURL = strings.TrimSpace(entry.DefaultBaseURL)
		}
		if baseURL == "" && len(bases) > 0 && defaultProtocol != "" {
			baseURL = bases[defaultProtocol]
		}
		if baseURL != "" {
			if err := checkBaseURL(baseURL); err != nil {
				return nil, err
			}
		}
		if len(bases) > 0 {
			if err := validateBases(bases); err != nil {
				return nil, err
			}
			if defaultProtocol != "" {
				if _, ok := bases[defaultProtocol]; !ok {
					return nil, platErr(codePlatformKindInvalid, connect.CodeInvalidArgument,
						fmt.Sprintf("default_protocol %q is not in bases", defaultProtocol))
				}
			}
		}
		// A plugin platform without bases declares its default dialect
		// on the manifest entry: stamp it as the row default so protocol
		// resolution answers by dialect key instead of the legacy kind
		// fallback. An explicit default (or any bases-carrying row)
		// keeps its own word untouched.
		if len(bases) == 0 && defaultProtocol == "" {
			switch d := strings.ToLower(strings.TrimSpace(entry.Dialect)); d {
			case "responses", "chat", "anthropic", "gemini", "messages":
				defaultProtocol = d
			}
		}
		// Plugin rows pull catalogs through the plugin hook, so a stored
		// models_url would promise an endpoint the gateway never dials.
		modelsURLVal = ""
		if err := checkModelsURL(modelsURLVal); err != nil {
			return nil, err
		}
	}
	templates, err := validateHeaderTemplates(req.Msg.GetHeaders())
	if err != nil {
		return nil, err
	}
	now := time.Now()
	row := store.PlatformRow{
		RouteAddress: id, Label: label, BaseURL: normalizeBaseURL(baseURL),
		Models: emptyModelsJSON(), TraitsFromCommon: true, Kind: kind,
		PluginID: pluginID, Enabled: true, Bases: bases, DefaultProtocol: defaultProtocol,
		Headers: serializeHeaders(templates), CreatedAt: now, UpdatedAt: now, ModelsURL: modelsURLVal,
	}
	if err := st.InsertPlatform(ctx, row); err != nil {
		msg := err.Error()
		if strings.Contains(strings.ToLower(msg), "unique") && strings.Contains(strings.ToLower(msg), "platform") {
			return nil, platErr(codePlatformAlreadyExists, connect.CodeAlreadyExists,
				fmt.Sprintf("platform %s already exists: %s", id, msg))
		}
		return nil, platErr(codePlatformWriteFailed, connect.CodeInternal,
			fmt.Sprintf("insert platform %s failed: %s", id, msg))
	}
	// 写时机③：落行后服务端反查自动填 plugin_ids——用户不选插件，
	// 前端零感知（matchPlatformPlugins 一处判定，与倒挂共用）。
	row.PluginIDs = matchPlatformPlugins(s.deps.Plugins, row)
	for _, pid := range row.PluginIDs {
		if err := st.ClaimPlatformPlugin(ctx, row.RouteAddress, pid); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
	}
	if saved, found, err := st.GetPlatformFull(ctx, row.RouteAddress); err == nil && found {
		row = saved
	}
	return connect.NewResponse(&adminv1.AddPlatformResponse{Platform: platformToProto(row)}), nil
}

// UpdatePlatform patches label/base_url/traits/headers and the dialect kind
// (TS updateOpenPlatform plus kind editing for non-plugin platforms).
// label/base_url/traits/headers/models_url ride with presence; kind only
// changes when the request carries it, and plugin-registered platforms are
// fixed (PLATFORM_KIND_FIXED).
func (s *service) UpdatePlatform(
	ctx context.Context,
	req *connect.Request[adminv1.UpdatePlatformRequest],
) (*connect.Response[adminv1.UpdatePlatformResponse], error) {
	st := s.platformStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: platform write face not wired"))
	}
	// Rows are located by autoincrement primary key; the deprecated
	// id/new_id fields are ignored. route_address is optional and only
	// a real change renames (plugin-registered platforms cannot rename)
	primaryID := req.Msg.GetPrimaryId()
	if primaryID == 0 {
		return nil, platErr(codePlatformIDMissing, connect.CodeInvalidArgument, "primary_id is empty")
	}
	row, found, err := st.GetPlatformByID(ctx, primaryID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, platErr(codePlatformNotFound, connect.CodeNotFound, fmt.Sprintf("no platform with primary id %d", primaryID))
	}
	id := row.RouteAddress
	newRoute := id
	rename := false
	if req.Msg.RouteAddress != nil {
		newRoute = strings.TrimSpace(*req.Msg.RouteAddress)
		rename = newRoute != id
	}
	label := row.Label
	if t := strings.TrimSpace(req.Msg.GetLabel()); t != "" {
		label = t
	}
	// A plugin-registered row is fixed in kind and plugin_id; the
	// stored plugin_id is authoritative, the entry-kind check covers
	// pre-decoupling rows a migration has not backfilled yet.
	pluginPlatform := row.PluginID != "" || s.isPluginKind(row.Kind)
	kind := row.Kind
	if req.Msg.Kind != nil {
		if pluginPlatform {
			return nil, platErr(codePlatformKindFixed, connect.CodeFailedPrecondition,
				fmt.Sprintf("平台 %s 由插件注册，类型固定不能改", id))
		}
		requested := strings.ToLower(strings.TrimSpace(*req.Msg.Kind))
		if requested != openPlatformKindName {
			return nil, platErr(codePlatformKindUnknown, connect.CodeInvalidArgument,
				fmt.Sprintf("no platform kind %s, creatable: %s (or an enabled plugin entry kind)", requested, openPlatformKindName))
		}
		kind = requested
	}
	baseURL := row.BaseURL
	if rename {
		if pluginPlatform {
			return nil, platErr(codePlatformIDFixed, connect.CodeInvalidArgument,
				fmt.Sprintf("平台 %s 由插件注册，id 固定不能改名", id))
		}
		if err := checkPlatformID(ctx, st, newRoute); err != nil {
			return nil, err
		}
		if _, found, err := st.GetPlatformFull(ctx, newRoute); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		} else if found {
			return nil, platErr(codePlatformAlreadyExists, connect.CodeAlreadyExists,
				fmt.Sprintf("platform %s already exists", newRoute))
		}
		if _, found, err := st.GetMcpServer(ctx, newRoute); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		} else if found {
			return nil, platErr(codePlatformAlreadyExists, connect.CodeAlreadyExists,
				fmt.Sprintf("platform %s already exists", newRoute))
		}
	}
	if !pluginPlatform && req.Msg.BaseUrl != nil {
		baseURL = strings.TrimSpace(*req.Msg.BaseUrl)
		if err := checkBaseURL(baseURL); err != nil {
			return nil, err
		}
	}
	modelsURLVal := row.ModelsURL
	if !pluginPlatform && req.Msg.ModelsUrl != nil {
		modelsURLVal = strings.TrimSpace(*req.Msg.ModelsUrl)
		if err := checkModelsURL(modelsURLVal); err != nil {
			return nil, err
		}
	}
	headers := parseStoredHeaders(row.Headers)
	if req.Msg.Headers != nil {
		templates, err := validateHeaderTemplates(req.Msg.Headers.GetItems())
		if err != nil {
			return nil, err
		}
		headers = templates
	}
	traits := row.TraitsFromCommon
	if req.Msg.TraitsFromCommon != nil {
		traits = *req.Msg.TraitsFromCommon
	}
	// Protocol bases + default + row switch (the decoupling write face).
	bases := row.Bases
	defaultProtocol := row.DefaultProtocol
	if req.Msg.Bases != nil {
		bases = normalizeBases(req.Msg.Bases.GetItems())
		if len(bases) == 0 {
			return nil, platErr(codePlatformBaseURLMissing, connect.CodeInvalidArgument, "bases is empty: an api platform needs at least one protocol base")
		}
		if err := validateBases(bases); err != nil {
			return nil, err
		}
	}
	if dp := strings.TrimSpace(req.Msg.GetDefaultProtocol()); dp != "" {
		defaultProtocol = dp
	}
	if len(bases) > 0 && (defaultProtocol != "" || kind == openPlatformKindName) {
		if _, ok := bases[defaultProtocol]; !ok {
			return nil, platErr(codePlatformKindInvalid, connect.CodeInvalidArgument,
				fmt.Sprintf("default_protocol %q is not in bases", defaultProtocol))
		}
	}
	if req.Msg.Bases != nil && len(row.Bases) > 0 {
		// A base may only disappear when nothing references it: not
		// the old default, and not any model's override protocol.
		var conflicts []string
		removed := []string{}
		for proto := range row.Bases {
			if _, kept := bases[proto]; !kept {
				removed = append(removed, proto)
			}
		}
		slices.Sort(removed)
		for _, proto := range removed {
			if proto == row.DefaultProtocol {
				conflicts = append(conflicts, fmt.Sprintf("protocol %q is the current default_protocol", proto))
			}
		}
		if ol, ok := interface{}(st).(interface {
			ListOverrides(ctx context.Context, platformID string) ([]store.OverrideRow, error)
		}); ok && len(removed) > 0 {
			overrides, oerr := ol.ListOverrides(ctx, id)
			if oerr != nil {
				return nil, connect.NewError(connect.CodeInternal, oerr)
			}
			removedSet := map[string]bool{}
			for _, proto := range removed {
				removedSet[proto] = true
			}
			for _, o := range overrides {
				if proto := store.OverrideProtocolOf(o.Data); proto != "" && removedSet[proto] {
					conflicts = append(conflicts, fmt.Sprintf("model %q uses protocol %q", o.ModelID, proto))
				}
			}
		}
		if len(conflicts) > 0 {
			return nil, platErr(codePlatformBaseInUse, connect.CodeFailedPrecondition,
				fmt.Sprintf("cannot delete referenced base(s): %s", strings.Join(conflicts, "; ")))
		}
	}
	enabled := row.Enabled
	if req.Msg.Enabled != nil {
		enabled = *req.Msg.Enabled
	}
	// A legacy base_url edit on an api row rewrites the default
	// protocol's base so the two write faces never disagree.
	if !pluginPlatform && req.Msg.BaseUrl != nil && req.Msg.Bases == nil && len(bases) > 0 && defaultProtocol != "" {
		bases[defaultProtocol] = normalizeBaseURL(baseURL)
	}
	if len(bases) > 0 && defaultProtocol != "" {
		if resolved, ok := bases[defaultProtocol]; ok {
			baseURL = resolved
		}
	}
	updated := store.PlatformRow{
		ID: row.ID, RouteAddress: newRoute, Label: label, BaseURL: normalizeBaseURL(baseURL),
		TraitsFromCommon: traits, Headers: serializeHeaders(headers),
		UpdatedAt: time.Now(), ModelsURL: modelsURLVal, Kind: kind,
		PluginID: row.PluginID, Enabled: enabled, Bases: bases, DefaultProtocol: defaultProtocol,
	}
	if rename {
		if err := st.RenamePlatform(ctx, row.ID, updated); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
	} else if err := st.UpdatePlatformRow(ctx, updated); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	saved, _, err := st.GetPlatformByID(ctx, row.ID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.UpdatePlatformResponse{Platform: platformToProto(saved)}), nil
}

// DeletePlatform removes a platform and everything it carried (TS
// deletePlatform): accounts (full forget+row delete), the platform row,
// its policy row, its model overrides, its session-map rows. Aggregate
// targets pointing at it stay (they read "platform disabled").
func (s *service) DeletePlatform(
	ctx context.Context,
	req *connect.Request[adminv1.DeletePlatformRequest],
) (*connect.Response[adminv1.DeletePlatformResponse], error) {
	st := s.platformStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: platform write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	row, found, err := st.GetPlatformFull(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, platErr(codePlatformNotFound, connect.CodeNotFound, fmt.Sprintf("no platform %s", id))
	}
	_ = row
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	for _, p := range providers {
		if p.Platform != id {
			continue
		}
		if _, err := st.DeleteProviderCredentials(ctx, p.ID); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		if err := st.DeleteCooldown(ctx, p.ID); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		if c, ok := st.(interface {
			DeleteResponseSessionsByAccount(context.Context, string) (int, error)
		}); ok {
			if _, err := c.DeleteResponseSessionsByAccount(ctx, p.ID); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		}
		if _, err := st.DeleteProviderRow(ctx, p.ID); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
	}
	deleted, err := st.DeletePlatformRow(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !deleted {
		return nil, platErr(codePlatformNotFound, connect.CodeNotFound,
			fmt.Sprintf("no platform %s (nothing deleted)", id))
	}
	if err := st.DeletePlatformPolicy(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if _, err := st.DeleteOverridesByPlatform(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if _, err := st.DeleteSessionMapByUpstream(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	// Platform-level residue (rows whose account row was already gone).
	if c, ok := st.(interface {
		DeleteResponseSessionsByPlatform(context.Context, string) (int, error)
	}); ok {
		if _, err := c.DeleteResponseSessionsByPlatform(ctx, id); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
	}
	return connect.NewResponse(&adminv1.DeletePlatformResponse{}), nil
}

// ── RefreshPlatformModels ──

// fetchPlatformModels asks a dialect platform for its model list with
// an account key (TS fetchOpenPlatformModels via accountKeyOf): the
// first enabled account's inference key, GET <base>/models. Returns
// ids + reported traits; any failure is an error the caller phrases.
func (s *service) fetchPlatformModels(ctx context.Context, st platformStore, row store.PlatformRow) (ids []string, traits map[string]modelTraits, msg string, ok bool) {
	if row.PluginID != "" || s.isPluginKind(row.Kind) {
		return nil, nil, "这个平台不需要从上游获取目录", false
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, nil, fmt.Sprintf("无法获取模型目录：%s", err.Error()), false
	}
	key := ""
	for _, p := range providers {
		if p.Platform != row.RouteAddress || !p.Enabled {
			continue
		}
		view, err := s.readInferenceKey(ctx, p.ID)
		if err == nil && view != "" {
			key = view
			break
		}
	}
	if key == "" {
		return nil, nil, "还没有可用的 API key，不向上游获取目录", false
	}
	resolved, rerr := store.ResolvePlatformProtocol(row, "")
	baseForModels := row.BaseURL
	protocol := ""
	if rerr == nil {
		baseForModels = resolved.BaseURL
		protocol = resolved.Protocol
	}
	endpoint := modelsURL(row.ModelsURL, baseForModels)
	fetched, ferr := fetchModelListDetailed(ctx, endpoint, key, protocol)
	if ferr != nil {
		return nil, nil, scrubCredentialText(fmt.Sprintf("无法获取模型目录（%s）：%v", endpoint, ferr), []string{key}), false
	}
	return fetched.ids, fetched.traits, "", true
}

// RefreshPlatformModels pulls the upstream catalog fresh (TS
// refreshOpenPlatformCatalog with force: a manual refresh pierces the
// failure backoff). Pull failure is not an error: the previous catalog
// stays and the answer says so.
func (s *service) RefreshPlatformModels(
	ctx context.Context,
	req *connect.Request[adminv1.RefreshPlatformModelsRequest],
) (*connect.Response[adminv1.RefreshPlatformModelsResponse], error) {
	st := s.platformStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: platform write face not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetPlatformId())
	row, found, err := st.GetPlatformFull(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return connect.NewResponse(&adminv1.RefreshPlatformModelsResponse{
			Ok: false, Message: fmt.Sprintf("没有这个平台：%s", id), Models: []string{},
		}), nil
	}
	if s.manualRefreshDisabledOf(row) {
		return connect.NewResponse(&adminv1.RefreshPlatformModelsResponse{
			Ok: false, Message: "该平台已声明禁止手动刷新模型目录", Models: s.hostCatalogIDsOf(row.RouteAddress),
		}), nil
	}
	// Plugin and open platforms share one pull path: single flight,
	// failure backoff and force all apply; only the write target differs
	out := s.pullPlatformCatalog(ctx, st, row, true)
	return connect.NewResponse(&adminv1.RefreshPlatformModelsResponse{
		Ok: out.ok, Message: out.message, Models: s.catalogIDsForResponse(ctx, st, row),
	}), nil
}

func sameTraits(a, b map[string]modelTraits) bool {
	ab, _ := json.Marshal(a)
	bb, _ := json.Marshal(b)
	return string(ab) == string(bb)
}

// mergeModelTraits keeps this round's reported traits and, per id,
// the row's previous traits for models the upstream did not report
// (TS mergeModelTraits: reported wins per field set).
func mergeModelTraits(old map[string]modelTraits, ids []string, reported map[string]modelTraits) map[string]modelTraits {
	out := map[string]modelTraits{}
	for _, id := range ids {
		if t, ok := reported[id]; ok && len(t) > 0 {
			out[id] = t
			continue
		}
		if t, ok := old[id]; ok {
			out[id] = t
		}
	}
	return out
}

// readInferenceKey reads one account's stored inference key value
// (TS accountKeyOf: the :key slot). Empty means no key.
func (s *service) readInferenceKey(ctx context.Context, accountID string) (string, error) {
	st := s.accountStoreOf()
	if st == nil {
		return "", errors.New("no store")
	}
	rec, found, err := st.GetSecret(ctx, keySecretID(accountID, "key"))
	if err != nil || !found {
		return "", err
	}
	m := decodeJSONObject(rec.Data)
	return strings.TrimSpace(firstString(m, "apiKey", "value")), nil
}

// ── ListProviderKinds / ListPlatformKinds ──

// providerKindCatalog is the static kind table ListProviderKinds
// answers (TS provider-kinds registry rows the panel reads):
// login method word, region need, supported policies, credential
// title/fields. Kinds without a registry row in Go stay absent — the
// panel renders from what it gets.
type providerKindMeta struct {
	Kind             string
	Label            string
	Login            string
	NeedsRegion      bool
	Regions          []string
	Policies         []adminv1.ProviderPolicy
	CredentialTitle  string
	CredentialFields []*adminv1.CredentialField
}

var providerKindCatalog = []providerKindMeta{
	{Kind: "api", Label: "API 开放平台", Login: "key", Policies: []adminv1.ProviderPolicy{adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE, adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK}, CredentialTitle: "凭据", CredentialFields: []*adminv1.CredentialField{{Name: "key", Label: "推理 Key", Hint: "API Key"}}},
}

// ListProviderKinds answers the adapter-kind registry (TS
// listProviderKinds). Static table; no store needed.
func (s *service) ListProviderKinds(
	ctx context.Context,
	req *connect.Request[adminv1.ListProviderKindsRequest],
) (*connect.Response[adminv1.ListProviderKindsResponse], error) {
	out := &adminv1.ListProviderKindsResponse{Kinds: []*adminv1.ProviderKind{}}
	for _, k := range append(append([]providerKindMeta(nil), providerKindCatalog...), s.pluginProviderKinds()...) {
		out.Kinds = append(out.Kinds, &adminv1.ProviderKind{
			Kind: k.Kind, Label: k.Label, Login: k.Login, NeedsRegion: k.NeedsRegion,
			Regions:         append([]string(nil), k.Regions...),
			Policies:        append([]adminv1.ProviderPolicy(nil), k.Policies...),
			CredentialTitle: k.CredentialTitle, CredentialFields: k.CredentialFields,
		})
	}
	return connect.NewResponse(out), nil
}

// pluginProviderKinds builds the plugin-kinds rows from loaded manifests
// (any source). Regions/policies/login come from the manifest; plugins
// sharing a kind merge their regions/policies (e.g. split regional plugins).
func (s *service) pluginProviderKinds() []providerKindMeta {
	byKind := map[string]*providerKindMeta{}
	var order []string
	for _, m := range s.pluginManifests() {
		for _, e := range m.Platforms {
			kind := strings.ToLower(strings.TrimSpace(e.Kind))
			if kind == "" {
				continue
			}
			if _, dup := byKind[kind]; dup {
				continue
			}
			label := strings.TrimSpace(m.DisplayLabel())
			if label == "" {
				label = kind
			}
			title := "凭据"
			if strings.EqualFold(strings.TrimSpace(m.InferWithForKind(kind)), "session") {
				title = "登录会话"
			}
			meta := &providerKindMeta{Kind: kind, Label: label, Login: strings.TrimSpace(e.Login), CredentialTitle: title}
			for _, p := range e.Policies {
				var pol adminv1.ProviderPolicy
				switch strings.ToLower(strings.TrimSpace(p)) {
				case "single":
					pol = adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE
				case "fallback":
					pol = adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK
				case "expiry_first":
					pol = adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST
				default:
					continue
				}
				found := false
				for _, existing := range meta.Policies {
					if existing == pol {
						found = true
						break
					}
				}
				if !found {
					meta.Policies = append(meta.Policies, pol)
				}
			}
			byKind[kind] = meta
			order = append(order, kind)
		}
	}
	out := make([]providerKindMeta, 0, len(order))
	for _, kind := range order {
		meta := byKind[kind]
		if meta.CredentialTitle != "登录会话" && len(meta.CredentialFields) == 0 {
			meta.CredentialFields = []*adminv1.CredentialField{{Name: "key", Label: "推理 Key"}}
		}
		out = append(out, *meta)
	}
	return out
}

// ListPlatformKinds answers the create-platform choices from exactly
// two sources: the open api kind, and every platforms[] entry of every
// enabled plugin. A disabled plugin contributes nothing, so its kinds
// cannot be chosen (and creating one is refused at AddPlatform).
func (s *service) ListPlatformKinds(
	ctx context.Context,
	req *connect.Request[adminv1.ListPlatformKindsRequest],
) (*connect.Response[adminv1.ListPlatformKindsResponse], error) {
	out := &adminv1.ListPlatformKindsResponse{Kinds: []*adminv1.PlatformKind{}}
	out.Kinds = append(out.Kinds, &adminv1.PlatformKind{
		Kind: openPlatformKindName, Label: "API 开放平台", Category: "open", DefaultBaseUrl: "",
	})
	if s.deps.Plugins != nil {
		for _, p := range s.deps.Plugins.List() {
			if p.State != pluginrt.StateActive {
				continue
			}
			for _, e := range p.Manifest.Platforms {
				label := p.Manifest.DisplayLabel()
				if label == "" {
					label = e.Kind
				}
				out.Kinds = append(out.Kinds, &adminv1.PlatformKind{
					Kind: e.Kind, Label: label, Category: "plugin", DefaultBaseUrl: e.DefaultBaseURL,
				})
			}
		}
	}
	return connect.NewResponse(out), nil
}

// ── SetPlatformPolicy ──

// policyWordOf maps the contract enum to the stored word (TS
// policyFromEnum); "" for UNSPECIFIED / unknown numbers.
func policyWordOf(p adminv1.ProviderPolicy) string {
	switch p {
	case adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE:
		return "single"
	case adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK:
		return "fallback"
	case adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST:
		return "expiry_first"
	default:
		return ""
	}
}

func policyEnumOf(word string) adminv1.ProviderPolicy {
	switch word {
	case "fallback":
		return adminv1.ProviderPolicy_PROVIDER_POLICY_FALLBACK
	case "expiry_first":
		return adminv1.ProviderPolicy_PROVIDER_POLICY_EXPIRY_FIRST
	default:
		return adminv1.ProviderPolicy_PROVIDER_POLICY_SINGLE
	}
}

// policyErrorText is TS policyErrorText verbatim.
func policyErrorText(v adminv1.ProviderPolicy) string {
	return fmt.Sprintf("不认识的策略：%d。只能选 单一（single）、降级（fallback）、余额到期优先（expiry_first）", int32(v))
}

// SetPlatformPolicy writes one platform's selection policy (TS
// setPlatformPolicy via service/platforms.ts). Unknown enum answers
// ok=false with the policy sentence; known words write.
//
// Deviation (有意偏离 TS): TS narrows by kind (a one-account platform
// only takes "single") through lib/platform/platforms.ts. The Go kind
// registry does not carry per-kind policy support yet, so this face
// accepts every known word for every platform. The narrowing lands
// with the kind-registry order.
func (s *service) SetPlatformPolicy(
	ctx context.Context,
	req *connect.Request[adminv1.SetPlatformPolicyRequest],
) (*connect.Response[adminv1.SetPlatformPolicyResponse], error) {
	st := s.platformStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: platform write face not wired"))
	}
	platform := strings.TrimSpace(req.Msg.GetPlatform())
	word := policyWordOf(req.Msg.GetPolicy())
	if word == "" {
		return connect.NewResponse(&adminv1.SetPlatformPolicyResponse{
			Ok: false, Message: policyErrorText(req.Msg.GetPolicy()),
		}), nil
	}
	if err := st.SetPlatformPolicy(ctx, platform, word); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.SetPlatformPolicyResponse{
		Ok: true, Message: fmt.Sprintf("已保存（%s）", word),
	}), nil
}

// ── upstream model list with traits (open-platforms.ts fetch) ──

type fetchedModels struct {
	ids    []string
	traits map[string]modelTraits
}

// fetchModelListDetailed is fetchModelList plus the reported traits:
// only fields the upstream actually reported are kept (TS contextOf /
// maxOutputOf / traitsFromUpstreamModel). The body is never surfaced
// in errors.
// catalogAuthHeaders is TS kind.catalogAuth: the headers a catalogue
// pull carries for one platform kind. Anthropic-family kinds answer
// x-api-key + anthropic-version (ANTHROPIC_VERSION 2023-06-01 —
// Bearer gets a 401 that looks like a bad key); chat/responses
// families answer Bearer. Both pull entrances (manual
// fetchPlatformModels and the automatic catalog_refresh.go face via
// pullPlatformCatalog) share this dispatch.
func catalogAuthHeaders(kind, key string) map[string]string {
	if k := strings.ToLower(strings.TrimSpace(kind)); k == "messages" || k == "anthropic" {
		return map[string]string{
			"x-api-key":         key,
			"anthropic-version": "2023-06-01",
		}
	}
	return map[string]string{"Authorization": "Bearer " + key}
}

func fetchModelListDetailed(ctx context.Context, base, key, kind string) (fetchedModels, error) {
	url := base
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return fetchedModels{}, err
	}
	for name, value := range catalogAuthHeaders(kind, key) {
		req.Header.Set(name, value)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return fetchedModels{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fetchedModels{}, fmt.Errorf("models list: HTTP %d", resp.StatusCode)
	}
	var root any
	if err := json.NewDecoder(resp.Body).Decode(&root); err != nil {
		return fetchedModels{}, err
	}
	entries, err := parseModelListEntries(root)
	if err != nil {
		return fetchedModels{}, err
	}
	out := fetchedModels{ids: []string{}, traits: map[string]modelTraits{}}
	seen := map[string]bool{}
	for _, entry := range entries {
		if entry.id == "" || seen[entry.id] {
			continue
		}
		seen[entry.id] = true
		out.ids = append(out.ids, entry.id)
		if len(entry.traits) > 0 {
			out.traits[entry.id] = entry.traits
		}
	}
	return out, nil
}

// parsedModelEntry is one model from an upstream /models answer (TS ParsedModel).
type parsedModelEntry struct {
	id     string
	traits modelTraits
}

// upstreamTraitPaths mirrors TS lib/upstream/open-platform-catalog.ts TRAIT_PATHS.
// Each key lists candidate JSON paths in priority order; `a[].b` means "try
// every element of array a". credits are deliberately not listed (the upstream
// calls multiplier / per-million price / credits all "price"; guessing units
// would be wrong).
var upstreamTraitPaths = map[string][]string{
	"contextWindow": {
		"context_length",
		"max_context_length",
		"limit.context",
		"input_modalities[].supported_inputs.max_context_length.value",
		"context_window",
		"max_input_tokens",
	},
	"maxOutputTokens": {
		"max_output_tokens",
		"max_output_length",
		"max_completion_tokens",
		"max_tokens",
		"limit.output",
	},
	"reasoning": {
		"supports_reasoning",
		"capabilities.reasoning.supported",
	},
	"toolCall": {
		"supports_tools",
		"capabilities.tools.supported",
	},
	"efforts": {
		"capabilities.reasoning.effort",
		"supported_efforts",
		"supportedEfforts",
	},
	"defaultEffort": {
		"default_effort",
		"reasoning.effort",
	},
	"modalitiesInput":  {"modalities.input"},
	"modalitiesOutput": {"modalities.output"},
}

// parseModelListEntries accepts both upstream list shapes (TS parseModelList):
// { data: [{ id }] } and { models: [{ name }] }.
func parseModelListEntries(root any) ([]parsedModelEntry, error) {
	body, ok := root.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("models list: unrecognized payload")
	}
	var rawList []any
	if v, ok := body["data"].([]any); ok {
		rawList = v
	} else if v, ok := body["models"].([]any); ok {
		rawList = v
	} else {
		return nil, fmt.Errorf("models list: unrecognized payload")
	}
	out := make([]parsedModelEntry, 0, len(rawList))
	for _, entry := range rawList {
		id := ""
		var item any
		switch x := entry.(type) {
		case string:
			id = strings.TrimSpace(x)
		case map[string]any:
			item = x
			if s, ok := x["id"].(string); ok {
				id = s
			}
			if strings.TrimSpace(id) == "" {
				if s, ok := x["name"].(string); ok {
					id = s
				}
			}
			id = strings.TrimSpace(id)
		}
		if id == "" {
			continue
		}
		var traits modelTraits
		if item != nil {
			traits = traitsFromUpstreamEntry(item)
		}
		out = append(out, parsedModelEntry{id: id, traits: traits})
	}
	return out, nil
}

// upstreamPathValue walks one TS trait path (`.` separated, `[]` wildcard).
func upstreamPathValue(root any, path string) (any, bool) {
	current := []any{root}
	for _, segment := range strings.Split(path, ".") {
		wildcard := strings.HasSuffix(segment, "[]")
		key := strings.TrimSuffix(segment, "[]")
		next := []any{}
		for _, node := range current {
			m, ok := node.(map[string]any)
			if !ok {
				continue
			}
			value, ok := m[key]
			if !ok || value == nil {
				continue
			}
			if wildcard {
				if arr, ok := value.([]any); ok && len(arr) > 0 {
					next = append(next, arr...)
				}
			} else {
				next = append(next, value)
			}
		}
		if len(next) == 0 {
			return nil, false
		}
		current = next
	}
	return current[0], true
}

func upstreamTraitNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if !math.IsNaN(n) && !math.IsInf(n, 0) && n >= 0 {
			return n, true
		}
	case float32:
		f := float64(n)
		if !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 {
			return f, true
		}
	case int:
		if n >= 0 {
			return float64(n), true
		}
	case int64:
		if n >= 0 {
			return float64(n), true
		}
	case json.Number:
		if f, err := n.Float64(); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 {
			return f, true
		}
	case string:
		if strings.TrimSpace(n) != "" {
			if f, err := strconv.ParseFloat(strings.TrimSpace(n), 64); err == nil &&
				!math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 {
				return f, true
			}
		}
	}
	return 0, false
}

func firstUpstreamTraitNumber(root any, paths []string) (float64, bool) {
	for _, path := range paths {
		v, ok := upstreamPathValue(root, path)
		if !ok {
			continue
		}
		if f, ok := upstreamTraitNumber(v); ok {
			return f, true
		}
	}
	return 0, false
}

func firstUpstreamTraitBool(root any, paths []string) (bool, bool) {
	for _, path := range paths {
		v, ok := upstreamPathValue(root, path)
		if !ok {
			continue
		}
		if b, ok := v.(bool); ok {
			return b, true
		}
	}
	return false, false
}

func firstUpstreamTraitString(root any, paths []string) (string, bool) {
	for _, path := range paths {
		v, ok := upstreamPathValue(root, path)
		if !ok {
			continue
		}
		if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s), true
		}
	}
	return "", false
}

func firstUpstreamTraitStringList(root any, paths []string) ([]string, bool) {
	for _, path := range paths {
		v, ok := upstreamPathValue(root, path)
		if !ok {
			continue
		}
		arr, ok := v.([]any)
		if !ok {
			continue
		}
		out := []string{}
		seen := map[string]bool{}
		for _, raw := range arr {
			name := ""
			if s, ok := raw.(string); ok {
				name = strings.TrimSpace(s)
			} else if raw != nil {
				name = strings.TrimSpace(fmt.Sprint(raw))
			}
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			out = append(out, name)
		}
		return out, true
	}
	return nil, false
}

// traitsFromUpstreamEntry ports TS traitsFromEntry: only fields the upstream
// actually reported are kept; 0 / false / [] are explicit answers and kept.
func traitsFromUpstreamEntry(entry any) modelTraits {
	t := modelTraits{}
	if v, ok := firstUpstreamTraitNumber(entry, upstreamTraitPaths["contextWindow"]); ok {
		t["contextWindow"] = v
	}
	if v, ok := firstUpstreamTraitNumber(entry, upstreamTraitPaths["maxOutputTokens"]); ok {
		t["maxOutputTokens"] = v
	}
	if v, ok := firstUpstreamTraitBool(entry, upstreamTraitPaths["reasoning"]); ok {
		t["reasoning"] = v
	}
	if v, ok := firstUpstreamTraitBool(entry, upstreamTraitPaths["toolCall"]); ok {
		t["toolCall"] = v
	}
	if v, ok := firstUpstreamTraitStringList(entry, upstreamTraitPaths["efforts"]); ok {
		t["efforts"] = v
	}
	if v, ok := firstUpstreamTraitStringList(entry, upstreamTraitPaths["modalitiesInput"]); ok {
		t["modalitiesInput"] = v
	}
	if v, ok := firstUpstreamTraitStringList(entry, upstreamTraitPaths["modalitiesOutput"]); ok {
		t["modalitiesOutput"] = v
	}
	if v, ok := firstUpstreamTraitString(entry, upstreamTraitPaths["defaultEffort"]); ok {
		t["defaultEffort"] = v
	}
	if b := readUpstreamBilling(entry); b.Mode != "none" {
		t["billing"] = billingTraitMap(b)
	}
	return t
}

// firstHTTPClient is referenced by the models fetch in models.go; kept
// here as the shared transport seam name.
var _ = http.MethodGet
