package agentchat

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"
)

const pluginFileSchema = `{"type":"object","properties":{
  "pluginId":{"type":"string","description":"Plugin directory name; when omitted path is relative to the plugins directory"},
  "path":{"type":"string","description":"Relative file path inside the plugins directory"},
  "content":{"type":"string","description":"Full new file content (write_file only)"}
},"required":["path"]}`

var allowedPluginWriteExt = map[string]bool{
	".js": true, ".mjs": true, ".cjs": true,
	".ts": true, ".mts": true, ".cts": true,
	".json": true, ".md": true, ".txt": true,
}

func (s *Service) registerPluginTools(reg *Registry) {
	if s.Plugins != nil {
		reg.add(Tool{
			Name:        "plugin_list",
			Description: "List registered plugins with their state and manifest summary",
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
			Schema:      json.RawMessage(`{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}`),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				obj, err := argsObject(args)
				if err != nil {
					return err.Error(), true
				}
				id := strings.TrimSpace(argsString(obj, "id"))
				if id == "" {
					return "plugin_reload requires id", true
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
	if strings.TrimSpace(s.PluginDir) != "" {
		reg.add(Tool{
			Name:        "plugin_read_file",
			Description: "Read a text/source file inside the plugins directory",
			Schema:      json.RawMessage(pluginFileSchema),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				return s.execPluginReadFile(args)
			},
		})
		reg.add(Tool{
			Name:        "plugin_write_file",
			Description: "Write a source/text file inside the plugins directory. Does not reload the plugin.",
			Schema:      json.RawMessage(pluginFileSchema),
			Kind:        "plugin",
			execute: func(ctx context.Context, args json.RawMessage) (string, bool) {
				return s.execPluginWriteFile(args)
			},
		})
	}
}

func (s *Service) auditPluginOp(op, pluginID, relPath string, size int, err error) {
	if s.Logger == nil {
		return
	}
	args := []any{"tool", "plugin_" + op, "pluginId", pluginID, "path", relPath, "bytes", size}
	if err != nil {
		args = append(args, "error", err.Error())
	}
	s.Logger.Info("agentchat plugin tool", args...)
}

type pluginFileTarget struct {
	PluginID string `json:"pluginId"`
	Path     string `json:"path"`
	Content  string `json:"content"`
}

func (s *Service) pluginTarget(args json.RawMessage) (pluginFileTarget, string, error) {
	var in pluginFileTarget
	if err := decodeArgs(args, &in); err != nil {
		return in, "", err
	}
	pluginID := strings.TrimSpace(in.PluginID)
	rel := strings.TrimSpace(in.Path)
	if rel == "" {
		return in, "", fmt.Errorf("path is required")
	}
	if filepath.IsAbs(rel) {
		return in, "", fmt.Errorf("absolute paths are not allowed")
	}
	combined := rel
	if pluginID != "" {
		combined = filepath.Join(pluginID, rel)
	}
	return in, combined, nil
}

func looksBinary(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	if bytesIndexByte(data, 0) >= 0 {
		return true
	}
	return !utf8.Valid(data)
}

func bytesIndexByte(b []byte, c byte) int {
	for i, v := range b {
		if v == c {
			return i
		}
	}
	return -1
}

func (s *Service) execPluginReadFile(args json.RawMessage) (string, bool) {
	in, combined, err := s.pluginTarget(args)
	pluginID := strings.TrimSpace(in.PluginID)
	auditErr := func(err error) (string, bool) {
		s.auditPluginOp("read_file", pluginID, combined, 0, err)
		return err.Error(), true
	}
	if err != nil {
		return auditErr(err)
	}
	resolved, err := resolveExistingFile(s.PluginDir, combined)
	if err != nil {
		return auditErr(err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return auditErr(fmt.Errorf("stat file: %w", err))
	}
	if info.Size() > 10*1024*1024 {
		return auditErr(fmt.Errorf("file too large to read (>10MB)"))
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return auditErr(fmt.Errorf("read file: %w", err))
	}
	if looksBinary(data) {
		return auditErr(fmt.Errorf("refusing to read binary or non-UTF-8 file"))
	}
	s.auditPluginOp("read_file", pluginID, combined, len(data), nil)
	return string(data), false
}

func (s *Service) execPluginWriteFile(args json.RawMessage) (string, bool) {
	in, combined, err := s.pluginTarget(args)
	pluginID := strings.TrimSpace(in.PluginID)
	auditErr := func(err error) (string, bool) {
		s.auditPluginOp("write_file", pluginID, combined, len(in.Content), err)
		return err.Error(), true
	}
	if err != nil {
		return auditErr(err)
	}
	ext := strings.ToLower(filepath.Ext(combined))
	if !allowedPluginWriteExt[ext] {
		return auditErr(fmt.Errorf("refusing to write non-source file type %s", ext))
	}
	data := []byte(in.Content)
	if looksBinary(data) {
		return auditErr(fmt.Errorf("refusing to write binary or non-UTF-8 content"))
	}
	target, err := resolveWriteTarget(s.PluginDir, combined)
	if err != nil {
		return auditErr(err)
	}
	if err := os.WriteFile(target, data, 0o644); err != nil {
		s.auditPluginOp("write_file", pluginID, combined, len(data), err)
		return "write file: " + err.Error(), true
	}
	s.auditPluginOp("write_file", pluginID, combined, len(data), nil)
	return fmt.Sprintf("wrote %d bytes to %s", len(data), combined), false
}
