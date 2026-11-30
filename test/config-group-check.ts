// test/config-group-check.ts — the declarations the shared config layer assembles
//
//   node --experimental-strip-types test/config-group-check.ts
//
// Offline: only the declaration modules are imported, no database and no upstream
//
// What it pins:
//   1. each simulated client exports exactly one rule with its own prefix and group
//   2. no rule claims an exact key, since these four all match by prefix
//   3. the prefixes and groups do not collide, so assembly cannot silently send
//      one platform's setting to another panel section

import "./data-dir-setup.ts";
import { check, finish, section } from "./harness.ts";
import { MINIMAX_CONFIG_GROUPS } from "../lib/minimax/config-group.ts";
import { QODER_CONFIG_GROUPS } from "../lib/qoder/config-group.ts";
import { WORKBUDDY_CONFIG_GROUPS } from "../lib/workbuddy/config-group.ts";
import { ZCODE_CONFIG_GROUPS } from "../lib/zcode/config-group.ts";

const DECLARATIONS = [
  ["minimax", MINIMAX_CONFIG_GROUPS, "MINIMAX_", "minimax"],
  ["qoder", QODER_CONFIG_GROUPS, "QODER_", "qoder"],
  ["workbuddy", WORKBUDDY_CONFIG_GROUPS, "WORKBUDDY_", "workbuddy"],
  ["zcode", ZCODE_CONFIG_GROUPS, "ZCODE_", "zcode"],
] as const;

for (const [name, rules, prefix, group] of DECLARATIONS) {
  section(name);
  check(`${name} declares one rule`, rules.length === 1, JSON.stringify(rules));
  // A whole-object comparison also pins the absence of a key rule: an extra
  // field would change the shape the shared assembler has to accept
  check(
    `${name} matches its prefix and panel group`,
    JSON.stringify(rules[0]) === JSON.stringify({ prefix, group }),
    JSON.stringify(rules[0]),
  );
}

section("no collisions");
const prefixes = DECLARATIONS.map(([, rules]) => rules[0].prefix);
const groups = DECLARATIONS.map(([, rules]) => rules[0].group);
check("each prefix is owned once", new Set(prefixes).size === prefixes.length, JSON.stringify(prefixes));
check("each group is owned once", new Set(groups).size === groups.length, JSON.stringify(groups));

finish();
