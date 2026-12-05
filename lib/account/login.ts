// lib/login.ts — the device flow, run by the server itself.
//
// The proxies own their credentials, so there is no separate "login program" to
// run and remember: a server whose upstream is enabled looks for its credential
// at startup and, if it is missing, runs the device flow itself. It prints the
// URL to approve and keeps serving in the meantime, so the first request fails
// with a clear 503 rather than a hang.
//
// Whether an upstream is enabled is decided elsewhere — see the enable flags in
// the server entry points. An upstream that is off is not looked at at all: no
// credential read, no login, no models advertised.
//
// Re-logging in means removing the session file; the next start picks it up.
//
// The flow itself belongs to the platform: each one declares its own startup
// login on its module (lib/<vendor>/session.ts), so this file only says who still
// needs one.

import { listProviders } from "../platform/providers.ts";

/** What happened: a session was already there, or one was made. */
export type LoginOutcome = "present" | "logged-in";


/**
 * Every provider that is on and has no credential yet.
 *
 * The provider table says which ones there are; this only says which of them
 * still need a login.
 */
export function providersNeedingLogin(kind: string): string[] {
  return listProviders()
    .filter((row) => row.enabled && row.kind === kind)
    .map((row) => row.id);
}
