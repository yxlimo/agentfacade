// lib/minimax/oauth.ts — the proxy's own MiniMax Code session, for running in a
// container where the desktop app's store is not readable.
//
// The proxy logs in with the same OAuth client the real MiniMax Code client uses
// (client_id `mcode-public`, audience `agent-backend`, scope `agent.default`) and keeps
// its own credential file, so nothing depends on the desktop app being present. The
// grant itself is the identity — there is no TLS fingerprint or header gate — so a
// plain HTTP client with this token is treated as a MiniMax Code client.
//
// Refreshing is safe here precisely because the session is the proxy's own: there is no
// `generation` to fight over with the desktop app, which is why the read-only file
// source can never refresh.
//
// Access tokens live ~1 hour, so the proxy refreshes with the refresh token, which
// rotates on every call (sliding window). As long as the container is alive the session
// survives restarts through the persisted file. The first login needs a browser once;
// everything after that is automatic.
//
// Note the two MiniMax auth domains are not interchangeable: an mmx CLI OAuth token or
// a platform API key gets 401 on this gateway (measured), because the gateway is locked
// to audience `agent-backend`. Only this grant works.

// The modules below live in lib/minimax/oauth/. This file is the facade: every
// caller keeps importing from here, so where a piece sits is an internal matter.
export { OAUTH_ORIGINS, OAUTH_REFRESH_BUFFER_MS, dataDir, sessionId } from "./oauth/endpoints.ts";
export { startDeviceAuthorization, pollDeviceTokenOnce, pollDeviceToken } from "./oauth/device.ts";
export type { DeviceAuthorization, DevicePoll } from "./oauth/device.ts";
export { loadSession, hasSession, saveSession } from "./oauth/session.ts";
export type { Session } from "./oauth/session.ts";
export { login } from "./oauth/login.ts";
export { refreshSession, ensureCredential, oauthStatus, revoke } from "./oauth/refresh.ts";
