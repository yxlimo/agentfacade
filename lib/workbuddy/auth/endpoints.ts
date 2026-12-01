import { configString } from "../../system/config.ts";

export type WorkBuddyRegion = "cn" | "global";

export interface WorkBuddyEndpoints {
  /** Where the user approves in a browser, and where the token comes from. */
  base: string;
  /** Origin of the web console, sent as Origin / Referer on the auth calls. */
  origin: string;
}

export const ENDPOINTS: Record<WorkBuddyRegion, WorkBuddyEndpoints> = {
  cn: {
    base: configString("WORKBUDDY_CN_BASE", "https://www.workbuddy.cn").replace(/\/+$/, ""),
    origin: configString("WORKBUDDY_CN_ORIGIN", "https://www.codebuddy.cn").replace(/\/+$/, ""),
  },
  global: {
    base: configString("WORKBUDDY_GLOBAL_BASE", "https://www.workbuddy.ai").replace(/\/+$/, ""),
    origin: configString("WORKBUDDY_GLOBAL_ORIGIN", "https://www.codebuddy.ai").replace(/\/+$/, ""),
  },
};

/** The API the desktop client and the CLI use. */
export const AUTH_STATE_PATH = "/v2/plugin/auth/state";
export const AUTH_TOKEN_PATH = "/v2/plugin/auth/token";
export const LOGIN_ACCOUNT_PATH = "/v2/plugin/login/account";
export const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
export const CONFIG_PATH = "/v3/config";
