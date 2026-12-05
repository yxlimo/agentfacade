// lib/qoder/session.ts — the startup login of one Qoder account.
//
// The regions are separate accounts with separate sessions, so each provider is
// decided on its own.

import { hasSession, login } from "./auth.ts";
import { qoderStatus } from "./auth.ts";
import type { PlatformSessionLogin } from "../upstream/platform-module.ts";

export const qoderSession: PlatformSessionLogin = {
  async ensure(providerId) {
    if (hasSession(providerId)) return "present";
    await login(providerId);
    return "logged-in";
  },
  describe(providerId) {
    const status = qoderStatus(providerId);
    return `expires in ${Math.round(Number(status.remainingSec ?? 0) / 60)} min`;
  },
};
