package admin

import (
	"testing"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
)

func TestCapabilityToProtoMcpTransform(t *testing.T) {
	got, ok := capabilityToProto(pluginrt.CapMcpTransform)
	if !ok || got != adminv1.PluginCapability_PLUGIN_CAPABILITY_MCP_TRANSFORM {
		t.Fatalf("CapMcpTransform mapped to (%v, %v)", got, ok)
	}
	if got, ok := capabilityToProto(pluginrt.Capability("no_such_capability")); ok || got != adminv1.PluginCapability_PLUGIN_CAPABILITY_UNSPECIFIED {
		t.Fatalf("unknown capability mapped to (%v, %v)", got, ok)
	}
}
