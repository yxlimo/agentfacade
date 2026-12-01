// lib/qoder/auth/endpoints.ts — the Qoder endpoints and the client constants.
//
// The upstream looks at these before anything else, so they live in one place:
// a base url that drifts from the path is a 405 that looks like a fingerprint
// mismatch.

import { configString, configNumber } from "../../system/config.ts";
export type QoderRegion = "cn" | "global";

/** Prod client id, decrypted from the CLI bundle. The other one is for daily/test. */
export const CLIENT_ID = "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb";

export interface QoderEndpoints {
  /** Where the user approves in a browser. */
  site: string;
  /** Device token poll / refresh / userinfo. */
  openapi: string;
  /** The inference endpoint: the CLI's own (COSY) protocol. */
  inferLegacy: string;
}

/**
 * The path the CLI's protocol is served on, in both regions.
 *
 * Named once because the base URL is derived from the full endpoint
 * (lib/kinds/qoder.ts shows the panel that base), and the two must not drift.
 */
export const LEGACY_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation";

export const ENDPOINTS: Record<QoderRegion, QoderEndpoints> = {
  cn: {
    site: "https://qoder.cn",
    openapi: configString("QODER_CN_OPENAPI_BASE", "https://openapi.qoder.com.cn").replace(/\/+$/, ""),
    inferLegacy: configString("QODER_CN_INFER_BASE", "https://gateway.qoder.com.cn").replace(/\/+$/, "") + LEGACY_PATH,
  },
  global: {
    site: "https://qoder.com",
    openapi: configString("QODER_GLOBAL_OPENAPI_BASE", "https://openapi.qoder.sh").replace(/\/+$/, ""),
    // The host the official client 1.1.86 itself defaults to. `api3.qoder.sh`
    // answers the same protocol and is a working alternative for when this one
    // is crowded.
    inferLegacy: configString("QODER_GLOBAL_LEGACY_BASE", "https://api2.qoder.sh").replace(/\/+$/, "") + LEGACY_PATH,
  },
};

export const REGION: QoderRegion = "global";
export const REGION_NAME = REGION;
export const ENDPOINT = ENDPOINTS[REGION];

export const CACHE_MS = configNumber("QODER_AUTH_CACHE_MS", 5000);
// A Qoder access token is good for about 30 days (measured: 2591998s), so the
// warning window is days, not minutes. The refresh token is good for about a
// year, which is why the refresh path is barely ever taken.
export const WARN_MS = configNumber("QODER_AUTH_WARN_MS", 7 * 24 * 60 * 60 * 1000);
export const REFRESH_BUFFER_MS = configNumber("QODER_REFRESH_BUFFER_MS", 24 * 60 * 60 * 1000);
export const POLL_INTERVAL_MS = configNumber("QODER_POLL_INTERVAL_MS", 1000);
export const POLL_TIMEOUT_MS = configNumber("QODER_POLL_TIMEOUT_MS", 5 * 60 * 1000);
// The version is the client's own, and it is what the upstream expects to see.
export const USER_AGENT = configString("QODER_USER_AGENT", "qoder/1.1.86");

export const QODER_WARN_MS = WARN_MS;
export const QODER_REFRESH_BUFFER_MS = REFRESH_BUFFER_MS;
