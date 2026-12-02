// test/system/config-group.ts — the declarations the shared config layer assembles
//
//   node --experimental-strip-types test/system/config-group.ts
//
// Offline: only the declaration modules and the config layer are imported, no
// database is written and no upstream is contacted
//
// What it pins:
//   1. each platform declares exactly the rules the assembler expects
//   2. prefixes, exact keys and groups do not collide
//   3. groupOf() sends real setting keys to the declared group — this catches a
//      declaration that exists but was never assembled into the shared table
//   4. an exact-key rule stays exact, rather than becoming a prefix rule

import "../shared/data-dir-setup.ts";
import { check, finish, section } from "../shared/harness.ts";
import { groupOf } from "../../lib/system/config.ts";
import { INTERN_AI_CONFIG_GROUPS } from "../../lib/intern-ai/config-group.ts";
import { MINIMAX_CONFIG_GROUPS } from "../../lib/minimax/config-group.ts";
import { QODER_CONFIG_GROUPS } from "../../lib/qoder/config-group.ts";
import { SENSENOVA_CONFIG_GROUPS } from "../../lib/sensenova/config-group.ts";
import { TOKENRHYTHM_CONFIG_GROUPS } from "../../lib/tokenrhythm/config-group.ts";
import { WORKBUDDY_CONFIG_GROUPS } from "../../lib/workbuddy/config-group.ts";
import { ZCODE_CONFIG_GROUPS } from "../../lib/zcode/config-group.ts";

const DECLARATIONS = [
  ["minimax", MINIMAX_CONFIG_GROUPS, [{ prefix: "MINIMAX_", group: "minimax" }]],
  ["qoder", QODER_CONFIG_GROUPS, [{ prefix: "QODER_", group: "qoder" }]],
  ["workbuddy", WORKBUDDY_CONFIG_GROUPS, [{ prefix: "WORKBUDDY_", group: "workbuddy" }]],
  [
    "tokenrhythm",
    TOKENRHYTHM_CONFIG_GROUPS,
    [
      { prefix: "TOKENRHYTHM_", group: "tokenrhythm" },
      { prefix: "TOKEN_RHYTHM_", group: "tokenrhythm" },
      { key: "TOKENRHYTHM", group: "tokenrhythm" },
    ],
  ],
  ["sensenova", SENSENOVA_CONFIG_GROUPS, [{ prefix: "SENSENOVA_", group: "sensenova" }]],
  ["intern-ai", INTERN_AI_CONFIG_GROUPS, [{ prefix: "INTERN_AI_", group: "intern-ai" }]],
  ["zcode", ZCODE_CONFIG_GROUPS, [{ prefix: "ZCODE_", group: "zcode" }]],
] as const;

section("declarations");
for (const [name, rules, expected] of DECLARATIONS) {
  check(`${name} declares the expected rules`, JSON.stringify(rules) === JSON.stringify(expected), JSON.stringify(rules));
}

section("no collisions");
const rules = DECLARATIONS.flatMap(([, declared]) => [...declared]);
const prefixes = rules.flatMap((rule) => ("prefix" in rule ? [rule.prefix] : []));
const keys = rules.flatMap((rule) => ("key" in rule ? [rule.key] : []));
const groups = DECLARATIONS.map(([, , expected]) => expected[0].group);
check("each prefix is owned once", new Set(prefixes).size === prefixes.length, JSON.stringify(prefixes));
check("each exact key is owned once", new Set(keys).size === keys.length, JSON.stringify(keys));
check("each group is owned once", new Set(groups).size === groups.length, JSON.stringify(groups));

section("assembled rules decide real setting keys");
// The ZCode keys used to land in general; each one is listed so dropping the
// declaration from the assembly turns twelve assertions red, not just one.
const KEY_GROUPS: readonly (readonly [string, string])[] = [
  ["MINIMAX_CLIENT_ID", "minimax"],
  ["MINIMAX_REGION", "minimax"],
  ["MINIMAX_PING_MS", "minimax"],
  ["QODER_EFFORT_TIERS", "qoder"],
  ["QODER_USER_AGENT", "qoder"],
  ["QODER_POLL_TIMEOUT_MS", "qoder"],
  ["WORKBUDDY_CHAT_BASE", "workbuddy"],
  ["WORKBUDDY_VERSION", "workbuddy"],
  ["WORKBUDDY_LOGIN_POLL_MS", "workbuddy"],
  ["TOKENRHYTHM_API_BASE", "tokenrhythm"],
  ["TOKENRHYTHM_INFER_BASE", "tokenrhythm"],
  ["TOKENRHYTHM", "tokenrhythm"],
  ["TOKEN_RHYTHM_LEGACY", "tokenrhythm"],
  ["SENSENOVA_BASE", "sensenova"],
  ["SENSENOVA_CLIENT_ID", "sensenova"],
  ["SENSENOVA_IAM_BASE", "sensenova"],
  ["INTERN_AI_SSO_BASE", "intern-ai"],
  ["INTERN_AI_SSO_API_BASE", "intern-ai"],
  ["INTERN_AI_DISCOVERY_CLIENT_ID", "intern-ai"],
  ["ZCODE_BASE_URL", "zcode"],
  ["ZCODE_PROVIDER", "zcode"],
  ["ZCODE_VERSION", "zcode"],
  ["ZCODE_POLL_INTERVAL_MS", "zcode"],
  ["ZCODE_POLL_TIMEOUT_MS", "zcode"],
  ["ZCODE_CLAIM_INTERVAL_MS", "zcode"],
  ["ZCODE_CLAIM_TIMEOUT_MS", "zcode"],
  ["ZCODE_CLAIM_APP_VERSION", "zcode"],
  ["ZCODE_MANUAL_CLAIM_TIMEOUT_MS", "zcode"],
  ["ZCODE_CLIENT_LANGUAGE", "zcode"],
  ["ZCODE_QUOTA_TIMEOUT_MS", "zcode"],
  ["ZCODE_MARKETING_TIMEOUT_MS", "zcode"],
  ["ROUTER_RETRY_BUDGET_MS", "gateway"],
  ["HEALTH_SNAPSHOT_MS", "gateway"],
  ["REQUIRE_API_KEY", "gateway"],
  ["USAGE_RETENTION_DAYS", "gateway"],
  ["PERIODIC_ENABLED", "gateway"],
  ["BENEFITS_DISABLED", "benefits"],
  ["UNKNOWN_SETTING", "general"],
];
for (const [key, expected] of KEY_GROUPS) {
  const actual = groupOf(key);
  check(`${key} → ${expected}`, actual === expected, `got ${actual}`);
}

section("exact keys are not prefixes");
const nearMiss = groupOf("TOKENRHYTHMX");
check("TOKENRHYTHMX stays general", nearMiss === "general", `got ${nearMiss}`);

finish();
