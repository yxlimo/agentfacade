package pluginrt

// uuid_test.go — host.uuid() 换成 official github.com/google/uuid 的 v7 后：
//   ① 真插件调用面拿到的是合法 UUID、版本位 7、变体位 RFC 4122，且连续两次
//      生成按时间递增（v7 的卖点）；
//   ② 熵源失败时 host.uuid() 抛出错误，不再返回旧实现那种「纳秒-秒」的
//      非法降级串（那会让插件的 state/hex 拼装悄悄用上非 UUID 值）。

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

const hostUUIDPluginSrc = `
export const manifest = { id: "uuidsyn", api: "^1", kind: "uuidsyn", label: "UuidSyn" };

export async function once() {
  return host.uuid();
}
`

func newSyntheticUUIDHost(t *testing.T) *Host {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "uuidsyn")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte(hostUUIDPluginSrc), 0o644); err != nil {
		t.Fatalf("write plugin: %v", err)
	}
	h := NewHost([]string{dir}, HostOptions{})
	if err := h.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	return h
}

// callUUID runs host.uuid() through the real plugin path and returns the
// value the plugin saw.
func callUUID(t *testing.T, h *Host) (string, error) {
	t.Helper()
	raw, err := h.CallHook(context.Background(), "uuidsyn", "", "once", nil)
	if err != nil {
		return "", err
	}
	return strings.Trim(string(raw), `"`), nil
}

func TestHostUUIDIsVersion7(t *testing.T) {
	h := newSyntheticUUIDHost(t)
	got, err := callUUID(t, h)
	if err != nil {
		t.Fatalf("host.uuid(): %v", err)
	}
	id, perr := uuid.Parse(got)
	if perr != nil {
		t.Fatalf("host.uuid() 回的不是合法 UUID：%q (%v)", got, perr)
	}
	if id.Version() != 7 {
		t.Fatalf("host.uuid() 版本位 = %d, want 7（%q）", id.Version(), got)
	}
	if id.Variant() != uuid.RFC4122 {
		t.Fatalf("host.uuid() 变体位 = %v, want RFC4122（%q）", id.Variant(), got)
	}
	first, err := callUUID(t, h)
	if err != nil {
		t.Fatalf("host.uuid() #2: %v", err)
	}
	second, err := callUUID(t, h)
	if err != nil {
		t.Fatalf("host.uuid() #3: %v", err)
	}
	if first == second {
		t.Fatalf("两次 host.uuid() 相同：%q", first)
	}
	if uuid.MustParse(first).String() > uuid.MustParse(second).String() {
		t.Fatalf("v7 应按时间递增：%q > %q", first, second)
	}
}

func TestHostUUIDGenerationFailureIsReported(t *testing.T) {
	original := uuidV7
	defer func() { uuidV7 = original }()
	uuidV7 = func() (uuid.UUID, error) {
		return uuid.Nil, errors.New("entropy source down")
	}
	h := newSyntheticUUIDHost(t)
	got, err := callUUID(t, h)
	if err == nil {
		t.Fatalf("熵源失败时 host.uuid() 应报错，实回 %q", got)
	}
	if !strings.Contains(err.Error(), "host.uuid") {
		t.Fatalf("错误应指明 host.uuid：%v", err)
	}
	if strings.Contains(got, "-") {
		t.Fatalf("不许返回降级的假 UUID：%q", got)
	}
}

func TestNewUUIDMintsPureV7(t *testing.T) {
	// 不经插件、直接调 mint 面：版本位与熵源失败同上的约束。
	got, err := newUUID()
	if err != nil {
		t.Fatalf("newUUID: %v", err)
	}
	if id, perr := uuid.Parse(got); perr != nil || id.Version() != 7 {
		t.Fatalf("newUUID() = %q (parse err %v)", got, perr)
	}
}
