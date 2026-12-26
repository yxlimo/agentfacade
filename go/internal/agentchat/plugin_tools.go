package agentchat

// plugin_tools.go — the chat-facing plugin tools. File operations are not
// implemented here: every plugin_fs_* call is dispatched into an
// agentkit/files Toolset rooted at the one plugin directory plugin_id
// selects, so path confinement, paging, unique-match edits, atomic
// writes, read-before-write and .git protection all come from that
// package. This file only translates arguments (plugin_id selection,
// grep literal escaping), audits, and maps agentkit refusals to tool
// errors.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"github.com/iodesystems/agentkit/files"
	"github.com/iodesystems/agentkit/llm"
)

var pluginFSBareNames = []string{files.List, files.Read, files.Grep, files.Edit, files.Write}

var (
	pluginFSDefsOnce sync.Once
	pluginFSDefs     map[string]llm.ToolDef
)

// pluginFSDef returns the agentkit definition for one bare tool name,
// building a throwaway template toolset once. The definitions carry no
// root, so one template serves every plugin root.
func pluginFSDef(bare string) (llm.ToolDef, bool) {
	pluginFSDefsOnce.Do(func() {
		pluginFSDefs = map[string]llm.ToolDef{}
		ts, err := files.New(files.Config{Root: ".", NamePrefix: "plugin_fs_"})
		if err != nil {
			return
		}
		for _, d := range ts.Defs() {
			pluginFSDefs[ts.Bare(d.Function.Name)] = d
		}
	})
	d, ok := pluginFSDefs[bare]
	return d, ok
}

// pluginFSSchema renders one agentkit tool's parameter schema with
// plugin_id injected as a required property, because plugin_id — never a
// path — is what selects the root the toolset dispatches against.
func pluginFSSchema(bare string) json.RawMessage {
	def, ok := pluginFSDef(bare)
	if !ok {
		return json.RawMessage(fallbackPluginFSSchema(bare))
	}
	raw, err := json.Marshal(def.Function.Parameters)
	if err != nil {
		return json.RawMessage(fallbackPluginFSSchema(bare))
	}
	var schema map[string]any
	if err := json.Unmarshal(raw, &schema); err != nil {
		return json.RawMessage(fallbackPluginFSSchema(bare))
	}
	props, _ := schema["properties"].(map[string]any)
	if props == nil {
		props = map[string]any{}
		schema["properties"] = props
	}
	props["plugin_id"] = map[string]any{
		"type":        "string",
		"description": "Id of the plugin whose directory is the tool root; must be a registered plugin or one created with create_plugin",
	}
	required, _ := schema["required"].([]any)
	hasPluginID := false
	for _, r := range required {
		if r == "plugin_id" {
			hasPluginID = true
		}
	}
	if !hasPluginID {
		required = append(required, "plugin_id")
	}
	schema["required"] = required
	if bare == files.Grep {
		// agentkit grep takes a regular expression; literal=true is the
		// adapter's promise that the pattern is quoted before dispatch.
		props["literal"] = map[string]any{
			"type":        "boolean",
			"description": "Treat pattern as literal text, not a regular expression",
		}
	}
	encoded, err := json.Marshal(schema)
	if err != nil {
		return json.RawMessage(fallbackPluginFSSchema(bare))
	}
	return encoded
}

func fallbackPluginFSSchema(bare string) string {
	base := `"plugin_id":{"type":"string","description":"Plugin id selecting the plugin root directory"}`
	switch bare {
	case files.List:
		return `{"type":"object","properties":{` + base + `,"path":{"type":"string"},"glob":{"type":"string"}},"required":["plugin_id"]}`
	case files.Grep:
		return `{"type":"object","properties":{` + base + `,"pattern":{"type":"string"},"path":{"type":"string"},"glob":{"type":"string"},"context":{"type":"integer"},"ignore_case":{"type":"boolean"},"literal":{"type":"boolean"}},"required":["plugin_id","pattern"]}`
	case files.Edit:
		return `{"type":"object","properties":{` + base + `,"path":{"type":"string"},"edits":{"type":"array","items":{"type":"object","properties":{"old":{"type":"string"},"new":{"type":"string"}},"required":["old","new"]}}},"required":["plugin_id","path","edits"]}`
	case files.Write:
		return `{"type":"object","properties":{` + base + `,"path":{"type":"string"},"content":{"type":"string"},"overwrite":{"type":"boolean"}},"required":["plugin_id","path","content"]}`
	default:
		return `{"type":"object","properties":{` + base + `,"path":{"type":"string"},"offset":{"type":"integer"},"limit":{"type":"integer"}},"required":["plugin_id","path"]}`
	}
}

func pluginFSDescription(bare string) string {
	def, ok := pluginFSDef(bare)
	if !ok {
		return "Plugin file tool " + bare + " inside the plugin selected by plugin_id"
	}
	return strings.TrimSpace(def.Function.Description) + " plugin_id selects the plugin root directory."
}

func validPluginID(id string) error {
	if id == "" {
		return fmt.Errorf("plugin_id is required")
	}
	if id == "." || id == ".." || strings.ContainsAny(id, "/\\") || strings.ContainsRune(id, 0) {
		return fmt.Errorf("plugin_id %q is not a valid plugin directory name", id)
	}
	return nil
}

// newPluginToolset mounts one agentkit/files toolset on a plugin root.
// Media reads are off because the chat loop is text-only: a media part
// would be silently dropped, so the tool says so in text instead.
func newPluginToolset(root string) (*files.Toolset, error) {
	off := files.MediaLimit{Mode: files.MediaOff}
	return files.New(files.Config{
		Root:       root,
		NamePrefix: "plugin_fs_",
		Tools:      pluginFSBareNames,
		Media: &files.MediaPolicy{
			Image: off, Audio: off, Video: off, PDF: off,
		},
	})
}

// resolvePluginRoot finds the directory plugin_id selects: a registered
// plugin's own path wins. An id matching no registered plugin is refused
// here; directories create_plugin made reach dispatch through the locked
// toolset cache instead, so a path argument alone can never widen the
// root.
func (s *Service) resolvePluginRoot(ctx context.Context, pluginID string) (string, error) {
	if s.Plugins != nil {
		if snaps, err := s.Plugins.List(ctx); err == nil {
			for _, snap := range snaps {
				if snap.ID != pluginID {
					continue
				}
				root := snap.Path
				if root == "" {
					if s.PluginDir == "" {
						return "", fmt.Errorf("plugin %q has no directory on disk", pluginID)
					}
					root = filepath.Join(s.PluginDir, pluginID)
				}
				info, err := os.Stat(root)
				if err != nil {
					return "", fmt.Errorf("plugin %q directory is not available", pluginID)
				}
				// A single-file plugin's registry path is its entry
				// file; the toolset root is the directory holding it.
				if !info.IsDir() {
					root = filepath.Dir(root)
				}
				return root, nil
			}
		}
	}
	// A directory that merely exists under the plugins root is not
	// enough: only a registered plugin or one create_plugin locked into
	// the toolset cache (pluginToolsetFor checks the cache before
	// resolving) may become a root, so a stray directory on disk never
	// silently widens the toolset's reach.
	return "", fmt.Errorf("plugin %q is not registered", pluginID)
}

// pluginToolsetFor returns the cached toolset locking pluginID's root,
// creating it on first use. The cache is what makes read-before-write
// tracking survive between chat runs for the same plugin.
func (s *Service) pluginToolsetFor(ctx context.Context, pluginID string) (*files.Toolset, error) {
	if err := validPluginID(pluginID); err != nil {
		return nil, err
	}
	s.pluginToolsetsMu.Lock()
	defer s.pluginToolsetsMu.Unlock()
	if s.pluginToolsets != nil {
		if ts, ok := s.pluginToolsets[pluginID]; ok {
			return ts, nil
		}
	}
	root, err := s.resolvePluginRoot(ctx, pluginID)
	if err != nil {
		return nil, err
	}
	ts, err := newPluginToolset(root)
	if err != nil {
		return nil, fmt.Errorf("plugin %q is not available: %w", pluginID, err)
	}
	if s.pluginToolsets == nil {
		s.pluginToolsets = map[string]*files.Toolset{}
	}
	s.pluginToolsets[pluginID] = ts
	return ts, nil
}

func (s *Service) registerPluginTools(reg *Registry) {
	if s.Plugins != nil {
		reg.add(Tool{
			Name:        "plugin_list",
			Description: "List registered plugins with their state, manifest summary and registered source when known",
			Schema:      json.RawMessage(emptyObjectSchema),
			Kind:        "plugin",
			execute: func(ctx context.Context, _ json.RawMessage) (string, bool) {
				plugins, err := s.Plugins.List(ctx)
				if err != nil {
					return err.Error(), true
				}
				if plugins == nil {
					plugins = []PluginSnapshot{}
				}
				encoded, _ := json.Marshal(plugins)
				return string(encoded), false
			},
		})
		reg.add(Tool{
			Name:        "plugin_reload",
			Description: "Reload one plugin from disk. A failed reload marks the plugin failed; plugin_list shows the resulting state.",
			Schema:      json.RawMessage(`{"type":"object","properties":{"plugin_id":{"type":"string"}},"required":["plugin_id"]}`),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				obj, err := argsObject(args)
				if err != nil {
					return err.Error(), true
				}
				id := strings.TrimSpace(argsString(obj, "plugin_id"))
				if id == "" {
					return "plugin_reload requires plugin_id", true
				}
				snap, err := s.Plugins.Reload(ctx, id)
				s.auditPluginOp("reload", id, "", 0, err)
				if err != nil {
					return err.Error(), true
				}
				encoded, _ := json.Marshal(snap)
				return string(encoded), false
			},
		})
	}
	if s.Admin != nil {
		reg.add(Tool{
			Name:        "plugin_update",
			Description: "Update one git-sourced plugin from its registered git source and reload it when its revision changed. Fails for plugins that were not downloaded from git.",
			Schema:      json.RawMessage(`{"type":"object","properties":{"plugin_id":{"type":"string"}},"required":["plugin_id"]}`),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				return s.execPluginUpdate(ctx, args)
			},
		})
	}
	if strings.TrimSpace(s.PluginDir) != "" {
		reg.add(Tool{
			Name:        "create_plugin",
			Description: "Create a new local plugin directory under the plugins root, write the required manifest JSON to manifest.json in it so the host registers the plugin as pending after a restart, and lock it as the target of plugin_fs_* calls through its plugin_id. Refuses an id that already exists; accepts no uploaded content beyond the manifest.",
			Schema:      json.RawMessage(`{"type":"object","properties":{"plugin_id":{"type":"string"},"manifest":{"type":["object","string"],"description":"Required plugin manifest as a JSON object (or a JSON string containing an object); its id must equal plugin_id and its api must be a host-supported ^1 version; written verbatim-normalized to manifest.json"}},"required":["plugin_id","manifest"]}`),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				return s.execCreatePlugin(ctx, args)
			},
		})
		for _, bare := range pluginFSBareNames {
			bare := bare
			reg.add(Tool{
				Name:        "plugin_fs_" + bare,
				Description: pluginFSDescription(bare),
				Schema:      pluginFSSchema(bare),
				Kind:        "plugin",
				execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
					return s.execPluginFS(ctx, bare, args)
				},
			})
		}
	}
}

func (s *Service) auditPluginOp(op, pluginID, relPath string, size int, err error) {
	if s.Logger == nil {
		return
	}
	args := []any{"tool", "plugin_" + op, "plugin_id", pluginID, "path", relPath, "bytes", size}
	if err != nil {
		args = append(args, "error", err.Error())
	}
	s.Logger.Info("agentchat plugin tool", args...)
}

// execPluginFS runs one plugin_fs_* call against the toolset plugin_id
// locks. Argument translation stops at plugin_id removal and the grep
// literal escape; everything else reaches agentkit unchanged.
func (s *Service) execPluginFS(ctx context.Context, bare string, args json.RawMessage) (string, bool) {
	fail := func(msg string) (string, bool) {
		s.auditPluginOp("fs_"+bare, "", "", 0, errors.New("tool error"))
		return msg, true
	}
	obj, err := argsObject(args)
	if err != nil {
		return fail(err.Error())
	}
	pluginID := strings.TrimSpace(argsString(obj, "plugin_id"))
	if err := validPluginID(pluginID); err != nil {
		return fail(err.Error())
	}
	ts, err := s.pluginToolsetFor(ctx, pluginID)
	if err != nil {
		s.auditPluginOp("fs_"+bare, pluginID, "", 0, errors.New("tool error"))
		return err.Error(), true
	}

	dispatch := make(map[string]json.RawMessage, len(obj))
	for key, raw := range obj {
		if key == "plugin_id" {
			continue
		}
		dispatch[key] = raw
	}
	if bare == files.Grep {
		literal := false
		if raw, ok := dispatch["literal"]; ok {
			_ = json.Unmarshal(raw, &literal)
			delete(dispatch, "literal")
		}
		if literal {
			pattern := strings.TrimSpace(argsString(obj, "pattern"))
			if pattern != "" {
				quoted, _ := json.Marshal(regexp.QuoteMeta(pattern))
				dispatch["pattern"] = quoted
			}
		}
	}
	encoded, err := json.Marshal(dispatch)
	if err != nil {
		return fail(err.Error())
	}
	res := ts.Dispatch(ctx, "plugin_fs_"+bare, string(encoded))
	text := res.Text
	if len(res.Parts) > 0 {
		text += "\n[media content is not shown by plugin file tools]"
	}
	isErr := strings.HasPrefix(text, "ERROR:")
	relPath := strings.TrimSpace(argsString(obj, "path"))
	var auditErr error
	if isErr {
		// Agentkit refusals can quote file content; the audit log gets
		// the fact of failure, never the quoted region.
		auditErr = errors.New("tool error")
	}
	s.auditPluginOp("fs_"+bare, pluginID, relPath, len(text), auditErr)
	return text, isErr
}

// parseCreatePluginManifest validates the required manifest argument and
// returns its normalized bytes for manifest.json on disk. The manifest may
// arrive as a JSON object or as a string holding one, because model tool
// arguments are not always structured that way. Every caller field is kept
// verbatim by round-tripping raw field values instead of a fixed struct, so
// fields the host knows tomorrow are not dropped today.
func parseCreatePluginManifest(raw json.RawMessage, pluginID string) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, fmt.Errorf("manifest is required: pass a JSON object with id equal to plugin_id and a ^1 api version")
	}
	candidate := trimmed
	if trimmed[0] == '"' {
		var text string
		if err := json.Unmarshal(trimmed, &text); err != nil {
			return nil, fmt.Errorf("manifest must be a JSON object: %w", err)
		}
		text = strings.TrimSpace(text)
		if text == "" {
			return nil, fmt.Errorf("manifest is required: pass a JSON object with id equal to plugin_id and a ^1 api version")
		}
		candidate = []byte(text)
	}
	if len(candidate) == 0 || candidate[0] != '{' {
		return nil, fmt.Errorf("manifest must be a JSON object")
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(candidate, &fields); err != nil {
		return nil, fmt.Errorf("manifest must be a JSON object: %w", err)
	}
	if fields == nil {
		return nil, fmt.Errorf("manifest must be a JSON object")
	}
	rawID, ok := fields["id"]
	if !ok {
		return nil, fmt.Errorf("manifest.id is required and must equal plugin_id %q", pluginID)
	}
	var manifestID string
	if err := json.Unmarshal(rawID, &manifestID); err != nil {
		return nil, fmt.Errorf("manifest.id must be a string equal to plugin_id %q", pluginID)
	}
	if manifestID != pluginID {
		return nil, fmt.Errorf("manifest.id %q does not match plugin_id %q", manifestID, pluginID)
	}
	rawAPI, ok := fields["api"]
	if !ok {
		return nil, fmt.Errorf("manifest.api is required and must be a host-supported ^1 version")
	}
	var api string
	if err := json.Unmarshal(rawAPI, &api); err != nil {
		return nil, fmt.Errorf("manifest.api must be a string naming a host-supported ^1 version")
	}
	if err := checkCreatePluginAPIVersion(api); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		return nil, fmt.Errorf("manifest must be a JSON object: %w", err)
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, encoded); err != nil {
		return nil, fmt.Errorf("manifest must be a JSON object: %w", err)
	}
	buf.WriteByte('\n')
	return buf.Bytes(), nil
}

// checkCreatePluginAPIVersion mirrors pluginrt's checkAPIVersion on purpose:
// a manifest create_plugin writes now must be one the host scan accepts after
// a restart, so the same ^1 major-line rule is applied here while empty stays
// a refusal because create_plugin requires the field to be present.
func checkCreatePluginAPIVersion(api string) error {
	s := strings.TrimSpace(api)
	if s == "" {
		return fmt.Errorf("manifest.api is required and must be a host-supported ^1 version")
	}
	s = strings.TrimPrefix(s, "^")
	s = strings.TrimPrefix(s, "~")
	major := s
	if i := strings.IndexAny(major, ".<>=! "); i >= 0 {
		major = major[:i]
	}
	if major != "1" {
		return fmt.Errorf("manifest.api %q is unsupported: host speaks ^1", api)
	}
	return nil
}

// execCreatePlugin creates the plugin directory and locks its toolset in
// the same critical section, so a duplicate id can never create a second
// root racing the first.
func (s *Service) execCreatePlugin(ctx context.Context, args json.RawMessage) (string, bool) {
	obj, err := argsObject(args)
	if err != nil {
		return err.Error(), true
	}
	pluginID := strings.TrimSpace(argsString(obj, "plugin_id"))
	if err := validPluginID(pluginID); err != nil {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return err.Error(), true
	}
	if strings.TrimSpace(s.PluginDir) == "" {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return "plugin creation is not configured", true
	}
	// The manifest is validated before any directory exists so a refused
	// create leaves neither a directory nor a cache entry behind and the
	// host scan after a restart sees only manifests it would accept.
	manifestRaw, hasManifest := obj["manifest"]
	if !hasManifest {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return "manifest is required: pass a JSON object with id equal to plugin_id and a ^1 api version", true
	}
	manifestBytes, err := parseCreatePluginManifest(manifestRaw, pluginID)
	if err != nil {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return err.Error(), true
	}

	s.pluginToolsetsMu.Lock()
	defer s.pluginToolsetsMu.Unlock()

	duplicate := func() (string, bool) {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return fmt.Sprintf("plugin %q already exists", pluginID), true
	}
	if s.pluginToolsets != nil {
		if _, ok := s.pluginToolsets[pluginID]; ok {
			return duplicate()
		}
	}
	if s.Plugins != nil {
		if snaps, lerr := s.Plugins.List(ctx); lerr == nil {
			for _, snap := range snaps {
				if snap.ID == pluginID {
					return duplicate()
				}
			}
		}
	}
	root := filepath.Join(s.PluginDir, pluginID)
	if _, err := os.Stat(root); err == nil {
		return duplicate()
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return "create plugin directory: " + err.Error(), true
	}
	// manifest.json is what lets the host scan register this directory as a
	// pending plugin after a restart; without it the directory would be
	// invisible once the in-process toolset cache is gone.
	if err := os.WriteFile(filepath.Join(root, "manifest.json"), manifestBytes, 0o644); err != nil {
		_ = os.RemoveAll(root)
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return "write plugin manifest: " + err.Error(), true
	}
	ts, err := newPluginToolset(root)
	if err != nil {
		_ = os.RemoveAll(root)
		s.auditPluginOp("create", pluginID, "", 0, errors.New("tool error"))
		return "create plugin directory: " + err.Error(), true
	}
	if s.pluginToolsets == nil {
		s.pluginToolsets = map[string]*files.Toolset{}
	}
	s.pluginToolsets[pluginID] = ts
	s.auditPluginOp("create", pluginID, "", 0, nil)
	encoded, _ := json.Marshal(map[string]any{
		"plugin_id": pluginID,
		"path":      pluginID,
		"created":   true,
	})
	return string(encoded), false
}

// execPluginUpdate delegates to the admin face's git update and returns
// its shared result; failures stay tool errors carrying the admin
// message (already scrubbed on that side).
func (s *Service) execPluginUpdate(ctx context.Context, args json.RawMessage) (string, bool) {
	obj, err := argsObject(args)
	if err != nil {
		return err.Error(), true
	}
	pluginID := strings.TrimSpace(argsString(obj, "plugin_id"))
	if pluginID == "" {
		return "plugin_update requires plugin_id", true
	}
	res, err := s.Admin.UpdatePluginFromGit(ctx, pluginID)
	s.auditPluginOp("update", pluginID, "", 0, err)
	if err != nil {
		return err.Error(), true
	}
	encoded, _ := json.Marshal(res)
	return string(encoded), false
}

// registerAccountInferenceTool adds account_test_inference next to the
// other gateway-admin tools. The audit records ids and outcome only.
func (s *Service) registerAccountInferenceTool(reg *Registry) {
	if s.Admin == nil {
		return
	}
	reg.add(Tool{
		Name:        "account_test_inference",
		Description: "Run one short inference probe against a model platform account (platform_id + account_id, optional credential_id). Returns the panel test's fields: ok, message, reply, model, durationMs, token counts, tokensPerSecond, checkedAt and the credentialId used. Never accepts or returns credential values.",
		Schema: json.RawMessage(`{"type":"object","properties":{
			"platform_id":{"type":"string","description":"Platform id the account belongs to"},
			"account_id":{"type":"string","description":"Account id under the platform"},
			"credential_id":{"type":"string","description":"Optional credential id of this account; omitted uses its unique inference credential"},
			"model":{"type":"string","description":"Model to probe"},
			"prompt":{"type":"string","description":"Optional probe prompt; a short default is used when omitted"},
			"effort":{"type":"string","description":"Optional reasoning effort"}
		},"required":["platform_id","account_id","model"]}`),
		Kind: "account",
		execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
			return s.execAccountTestInference(ctx, args)
		},
	})
}

func (s *Service) execAccountTestInference(ctx context.Context, args json.RawMessage) (string, bool) {
	obj, err := argsObject(args)
	if err != nil {
		return err.Error(), true
	}
	spec := AccountInferenceSpec{
		PlatformID:   strings.TrimSpace(argsString(obj, "platform_id")),
		AccountID:    strings.TrimSpace(argsString(obj, "account_id")),
		CredentialID: strings.TrimSpace(argsString(obj, "credential_id")),
		Model:        strings.TrimSpace(argsString(obj, "model")),
		Prompt:       argsString(obj, "prompt"),
		Effort:       strings.TrimSpace(argsString(obj, "effort")),
	}
	audit := func(res AccountInferenceResult, aerr error) {
		if s.Logger == nil {
			return
		}
		logErr := aerr
		if logErr != nil {
			logErr = errors.New("tool error")
		}
		// Prompt, reply and credential values never enter the log; ids
		// and the outcome are enough to trace a probe.
		s.Logger.Info("agentchat account inference test",
			"tool", "account_test_inference",
			"platform_id", spec.PlatformID,
			"account_id", spec.AccountID,
			"ok", res.OK,
			"error", logErr)
	}
	if spec.PlatformID == "" || spec.AccountID == "" || spec.Model == "" {
		audit(AccountInferenceResult{}, errors.New("missing required fields"))
		return "account_test_inference requires platform_id, account_id and model", true
	}
	res, err := s.Admin.TestAccountInference(ctx, spec)
	audit(res, err)
	if err != nil {
		return err.Error(), true
	}
	encoded, _ := json.Marshal(res)
	return string(encoded), false
}
