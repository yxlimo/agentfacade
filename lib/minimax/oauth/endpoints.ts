// lib/minimax/oauth/endpoints.ts — where the MiniMax Code login endpoints are,
// and how this host is configured.
import { configString, configNumber } from "../../system/config.ts";
import { DEFAULT_AUDIENCE, DEFAULT_CLIENT_ID, DEFAULT_REGION, DEFAULT_SCOPES } from "../../account/credential.ts";
import { dataDir as sharedDataDir } from "../../core/paths.ts";
import { providerSecretId } from "../../platform/providers.ts";
import { resolveHost } from "../hosts.ts";

/** Prod OAuth origins per region (packages/oauth-core/src/endpoint-config.ts). */
export const OAUTH_ORIGINS: Record<"cn" | "en", string> = {
  cn: "https://account.minimax.cn",
  en: "https://account.minimax.io",
};

export const CLIENT_ID = configString("MINIMAX_CLIENT_ID", DEFAULT_CLIENT_ID);
export const AUDIENCE = configString("MINIMAX_AUDIENCE", DEFAULT_AUDIENCE);
export const SCOPES = configString("MINIMAX_SCOPES", DEFAULT_SCOPES.join(" ")).split(/\s+/).filter(Boolean);
export const REGION = configString("MINIMAX_REGION", DEFAULT_REGION);
/**
 * Where the login endpoints are.
 *
 * Resolved at load, like the rest — lib/system/config.ts answers a setting once per
 * process.
 *
 * No shared layer, unlike the other hosts: `MINIMAX_API_BASE` moves the
 * balance, the points and the inference calls, all of which are what an
 * account spends and what a mirror or a self-test needs to divert. Logging in
 * is not that — it is the grant that produces the credential the others spend,
 * and moving it along with them would let one "point the balance at my fake
 * upstream" setting rewrite the login flow too. So this host answers to its own
 * setting only, and the region's table behind it.
 *
 * The region arrives spelled `cn` / `en` / `global`; resolveHost is the one
 * place that knows which of those name the same region.
 */
export const ORIGIN = resolveHost({
  setting: "MINIMAX_OAUTH_ORIGIN",
  defaults: OAUTH_ORIGINS,
  region: REGION,
});
export const CACHE_MS = configNumber("MINIMAX_AUTH_CACHE_MS", 5000);
// Refresh when this much life is left. The real client uses 5 min; a 1-hour token
// means the proxy refreshes roughly once an hour.
export const REFRESH_BUFFER_MS = configNumber("MINIMAX_REFRESH_BUFFER_MS", 5 * 60 * 1000);
// How often the device flow asks the upstream, and how long it may keep asking.
// The upstream's own numbers win (the ticket carries them); these are the floor
// the framework falls back to.
export const DEVICE_POLL_INTERVAL_MS = configNumber("MINIMAX_POLL_INTERVAL_MS", 5000);
export const DEVICE_POLL_TIMEOUT_MS = configNumber("MINIMAX_POLL_TIMEOUT_MS", 300_000);

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export function dataDir(): string {
  return sharedDataDir();
}

/**
 * Where the session lives in the database.
 *
 * The session belongs to the provider, not to the kind: two MiniMax Code
 * accounts are two providers, each with its own session.
 */
export function sessionId(providerId = "minimax"): string {
  return providerSecretId(providerId);
}

export const OAUTH_REFRESH_BUFFER_MS = REFRESH_BUFFER_MS;
