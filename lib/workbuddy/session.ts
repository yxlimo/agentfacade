// lib/workbuddy/session.ts — the startup login of one WorkBuddy account.

import { hasSession, login } from "./auth.ts";
import { workbuddyStatus } from "./auth.ts";
import type { PlatformSessionLogin } from "../upstream/platform-module.ts";

export const workbuddySession: PlatformSessionLogin = {
  async ensure(providerId) {
    if (hasSession(providerId)) return "present";
    await login(providerId);
    return "logged-in";
  },
  describe(providerId) {
    const status = workbuddyStatus(providerId);
    return `expires in ${Math.round(Number(status.remainingSec ?? 0) / 60)} min`;
  },
};
