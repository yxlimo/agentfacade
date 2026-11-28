// lib/qoder/auth.ts — the proxy's own Qoder session.
//
// Qoder's CLI authenticates with a PKCE device flow, but not the shape the OAuth
// device flow normally has: there is no "device code" endpoint. The client generates
// the verifier and its S256 challenge locally, sends the user to a page that binds
// challenge ↔ nonce ↔ account, then polls with the verifier. A 404 from the poll
// endpoint means "the user has not approved yet" — it is a wait, not an error.
//
// The session is ours alone (no desktop app to fight over a credential file with),
// so refreshing is unambiguous. The refresh token rotates on every call, so the
// file must survive restarts.
//
// Two regions, one client id:
//   cn     qoder.cn            openapi.qoder.com.cn   gateway.qoder.com.cn
//   global qoder.com           openapi.qoder.sh       api2.qoder.sh
// The client id differs between prod and the daily/test environments, not between
// regions — both use the prod one.
//
// Both regions speak one inference protocol: the CLI's own (see lib/qoder/legacy.ts).
// The official client 1.1.86 has no other one — its host table no longer lists the
// OpenAI-dialect host, and its `model_server_transport` gate defaults to off.

export { CLIENT_ID, ENDPOINT, ENDPOINTS, LEGACY_PATH, QODER_REFRESH_BUFFER_MS, QODER_WARN_MS, REGION, REGION_NAME, USER_AGENT } from "./auth/endpoints.ts";
export { buildDeviceAuthorization, deviceIdentity, newMachineIdentity, pollDeviceToken, pollDeviceTokenOnce } from "./auth/device.ts";
export { login } from "./auth/login.ts";
export { ensureCredential, qoderStatus, refreshSession } from "./auth/refresh.ts";
export { dataDir, hasSession, loadSession, loginHint, regionOf, saveSession, sessionId } from "./auth/session.ts";
export type { DeviceAuthorization, DevicePoll } from "./auth/device.ts";
export type { QoderEndpoints, QoderRegion } from "./auth/endpoints.ts";
export type { QoderSession } from "./auth/session.ts";
