package main

import (
	"crypto/rand"
	"encoding/hex"
)

// newInternalMCPToken mints the process-only credential the chat MCP client
// presents to the /mcp routes. It lives only in memory for one process
// lifetime because the gateway API key is stored solely as a one-way hash,
// so no plaintext gateway key exists for the internal client to reuse.
func newInternalMCPToken() (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}
