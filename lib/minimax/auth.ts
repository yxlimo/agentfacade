// lib/minimax/auth.ts — which credential source the proxy uses. Both produce the same
// Credential (lib/account/credential.ts), so nothing above this layer cares which one is active.
//
//   MINIMAX_AUTH_MODE=oauth   (default) the proxy's own session: it logs in once and
//                             refreshes itself. This is the Docker route, and the only
//                             one that works in a container.
//   MINIMAX_AUTH_MODE=file    read-only view of the MiniMax Code desktop app's store.
//                             Works only when that store is readable from inside the
//                             process, and can never refresh.
//
// The distinction that matters: who owns the session. The file source must not refresh
// because the desktop app tracks a `generation` and would see a session change; the
// oauth source is the sole writer of its own file, so refreshing is unambiguous.

import { configString } from "../system/config.ts";
import { AuthError } from "../account/credential.ts";
import type { Credential } from "../account/credential.ts";
import * as fileStore from "./file-store.ts";
import * as oauth from "./oauth.ts";

export type AuthMode = "oauth" | "file";

const RAW_MODE = configString("MINIMAX_AUTH_MODE", "oauth").trim().toLowerCase();
export const AUTH_MODE: AuthMode = RAW_MODE === "file" ? "file" : "oauth";

/**
 * The credential as it is now.
 *
 * Nobody refreshes here: the timer does that, and it does it before the token
 * runs out. A request that finds an expired token says so.
 *
 * In file mode this layer cannot refresh at all — it waits for the desktop app
 * to have done it.
 */
export async function readCredential(providerId = "minimax"): Promise<Credential> {
  if (AUTH_MODE === "file") return fileStore.readFileCredential();
  return oauth.ensureCredential(providerId);
}

/** Shape for /health — never throws, reports what is wrong instead. */
export function credentialStatus(providerId = "minimax"): Record<string, unknown> {
  const status = AUTH_MODE === "file" ? fileStore.fileCredentialStatus() : oauth.oauthStatus(providerId);
  return { mode: AUTH_MODE, ...status };
}

export { AuthError };
export type { Credential };

/** 这份会话是什么时候登录的。用于判「上游拒的是不是现在这一把令牌」。 */
export function loginAtMs(providerId = "minimax"): number {
  if (AUTH_MODE === "file") return 0;
  const session = oauth.loadSession(providerId);
  return Number(session?.loginAtMs ?? 0);
}
