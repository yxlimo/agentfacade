// lib/workbuddy/auth.ts — the proxy's own WorkBuddy session.
//
// WorkBuddy signs in through a browser. The client asks the server for a
// state, sends the user to a login page, and then polls for the token; the
// state lives on the server, so the proxy only has to keep it and ask again.
// The answer is a JWT — the account id is its `sub` claim.
//
// The session is ours alone (the desktop app keeps its own, encrypted), so
// refreshing is unambiguous. The refresh token rotates on every refresh, so
// the file must survive restarts.
//
// Two regions: China (www.workbuddy.cn) and the international one
// (www.workbuddy.ai). The endpoints are configurable because the region moved
// host once already: the desktop client talks to www.workbuddy.cn, the older
// gateway was copilot.tencent.com, and the account's own domain decides which
// one answers for it.

export { accountHeaders, acpConnectionIdFor, chatBase, chatHeaders, workbuddyDeviceId } from "./auth/http.ts";
export { AUTH_STATE_PATH, AUTH_TOKEN_PATH, CONFIG_PATH, ENDPOINTS, LOGIN_ACCOUNT_PATH, REFRESH_PATH } from "./auth/endpoints.ts";
export { dataDir, hasSession, jwtUid, loadSession, regionFrom, regionOf, saveSession, sessionId } from "./auth/session.ts";
export { login, pollLogin, startLogin } from "./auth/login.ts";
export { ensureCredential, refreshSession, workbuddyStatus } from "./auth/refresh.ts";

export type { WorkBuddyEndpoints, WorkBuddyRegion } from "./auth/endpoints.ts";
export type { WorkBuddySession } from "./auth/session.ts";
export type { WorkBuddyLoginStart } from "./auth/login.ts";
