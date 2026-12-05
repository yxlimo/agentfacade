// lib/minimax/session.ts — the startup login of a MiniMax account.
//
// The server owns the credentials, so a start with no session runs the device flow
// itself, in the background: the URL goes to the log and the operator approves it.

import { hasSession, login } from "./oauth.ts";
import { readCredential } from "./auth.ts";
import type { PlatformSessionLogin } from "../upstream/platform-module.ts";

export const minimaxSession: PlatformSessionLogin = {
  async ensure(providerId) {
    if (hasSession(providerId)) return "present";
    await login(providerId);
    return "logged-in";
  },
  async describe(providerId) {
    const cred = await readCredential(providerId);
    return `generation ${cred.generation}, expires in ${Math.round(cred.remainingMs / 60000)} min`;
  },
};
