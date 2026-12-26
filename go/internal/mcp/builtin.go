package mcp

// This file intentionally contains no code. The gateway used to serve a
// built-in web-tools MCP server at /mcp/web, but web_search and web_fetch
// are independent gateway capabilities, not MCP tools: chat registers them
// natively and POST /v1/web/search and POST /v1/web/fetch serve them
// directly. MCP entries now exist only for real registered upstream
// servers, so the built-in server branch was removed entirely.
