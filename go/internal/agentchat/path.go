package agentchat

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// secureJoin resolves rel inside root, rejecting absolute paths, NUL bytes,
// traversal outside root and symlink escapes. root must exist.
func secureJoin(root, rel string) (string, error) {
	if root == "" {
		return "", fmt.Errorf("root dir is not configured")
	}
	if strings.TrimSpace(rel) == "" {
		return "", fmt.Errorf("path is required")
	}
	if strings.ContainsRune(rel, 0) {
		return "", fmt.Errorf("path contains NUL byte")
	}
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("absolute paths are not allowed")
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		return "", fmt.Errorf("root directory unavailable")
	}
	cleaned := filepath.Clean(rel)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes root directory")
	}
	target := filepath.Join(rootReal, cleaned)
	relCheck, err := filepath.Rel(rootReal, target)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes root directory")
	}
	return target, nil
}

// resolveExistingFile resolves rel inside root and requires the existing
// entry (including any symlink resolution) to stay under root.
func resolveExistingFile(root, rel string) (string, error) {
	target, err := secureJoin(root, rel)
	if err != nil {
		return "", err
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		return "", fmt.Errorf("root directory unavailable")
	}
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return "", fmt.Errorf("file not found")
	}
	check, err := filepath.Rel(rootReal, realTarget)
	if err != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes root directory")
	}
	info, err := os.Stat(realTarget)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("path is not a file")
	}
	return realTarget, nil
}

// resolveWriteTarget resolves rel inside root for writing; the parent directory
// must resolve inside root and an existing target symlink is always refused.
func resolveWriteTarget(root, rel string) (string, error) {
	target, err := secureJoin(root, rel)
	if err != nil {
		return "", err
	}
	if info, lerr := os.Lstat(target); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("refusing to write through a symlink")
		}
		if info.IsDir() {
			return "", fmt.Errorf("target is a directory")
		}
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	rootReal, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		return "", fmt.Errorf("root directory unavailable")
	}
	parent := filepath.Dir(target)
	parentReal, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", fmt.Errorf("parent directory does not exist")
	}
	check, err := filepath.Rel(rootReal, parentReal)
	if err != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes root directory")
	}
	return target, nil
}
