import { configNumber, configString } from "../../system/config.ts";

/** The server answers this while the user has not approved yet. */
export const LOGIN_PENDING = 11217;

/**
 * The platform the auth endpoints are asked about.
 *
 * The official client asks for `workbuddy` — that is what its product
 * configuration says — even though it is the CLI talking.
 */
export const AUTH_PLATFORM = configString("WORKBUDDY_AUTH_PLATFORM", "workbuddy");

/**
 * The version the identity headers claim to be.
 *
 * The version a request reports is the desktop app's: the client's VLM gateway
 * rewrites the CLI's version header to `app.getVersion()` before the request
 * leaves the machine, and that is what the upstream sees.
 */
/** The version of the desktop app — the one the upstream sees. */
export const DESKTOP_VERSION_CN = configString("WORKBUDDY_VERSION", "5.8.3");

export const REFRESH_BUFFER_MS = configNumber("WORKBUDDY_REFRESH_BUFFER_MS", 24 * 3600 * 1000);
export const WARN_MS = configNumber("WORKBUDDY_AUTH_WARN_MS", 7 * 24 * 3600 * 1000);
export const CACHE_MS = configNumber("WORKBUDDY_AUTH_CACHE_MS", 5000);
export const POLL_INTERVAL_MS = configNumber("WORKBUDDY_LOGIN_POLL_MS", 3000);
export const LOGIN_TIMEOUT_MS = configNumber("WORKBUDDY_LOGIN_TIMEOUT_MS", 10 * 60 * 1000);
