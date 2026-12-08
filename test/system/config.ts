// test/system/config.ts — the settings layer, checked on its own.
//
// The settings come from three places: the database, the environment and the
// default in the code. This checks the order of them, because a service that
// reads the wrong one changes its behaviour without saying anything.
//
// The second half checks the panel grouping: which panel a setting belongs to
// is decided by the rules each platform declares, and by groupOf() here, which
// assembles them
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, equal, finish, section } from "../shared/harness.ts";
const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "buddy-config-")), "data");
process.env.FACADE_DATA_DIR = dbFile;

// The environment answers two of them, so the order can be seen.
process.env.CHECK_FLAG = "true";
process.env.CHECK_STRING = "from-env";

const {
  configString,
  configFlag,
  configNumber,
  configOverride,
  configClear,
  configOverrides,
  configSnapshot,
  groupOf,
} = await import("../../lib/system/config.ts");

// The rules live in the platform modules, and the registry answers for them:
// this file imports the registry to ask, not seven constants to assemble.
const { platformPluginOf, platformPlugins, registerPlatformPlugin } = await import("../../lib/upstream/platform-plugin.ts");

// The environment is used when the database says nothing.
equal("flag from the environment", configFlag("CHECK_FLAG", false), true);
equal("string from the environment", configString("CHECK_STRING", "fallback"), "from-env");
equal("number from the default", configNumber("CHECK_NUMBER", 7), 7);

// The environment wins over the database: what the deployment pins, the
// deployment decides.
configOverride("CHECK_FLAG", "false");
equal("flag still from the environment", configFlag("CHECK_FLAG", true), true);

// But the panel's value is not thrown away by it: it waits in the database.
equal(
  "the panel's value is kept",
  configOverrides().find((o) => o.key === "CHECK_FLAG")?.value,
  "false",
);

// A setting the environment does not pin is the database's.
configOverride("CHECK_NUMBER", "42");
equal("number from the database", configNumber("CHECK_NUMBER", 7), 42);

// A value that makes no sense falls back rather than break the service.
configOverride("CHECK_NUMBER", "not-a-number");
equal("unusable number falls back", configNumber("CHECK_NUMBER", 7), 7);

// And clearing hands the setting back to the environment.
configClear("CHECK_FLAG");
equal("flag back from the environment", configFlag("CHECK_FLAG", false), true);
equal(
  "the panel's value is gone",
  configOverrides().find((o) => o.key === "CHECK_FLAG"),
  undefined,
);

// The snapshot knows where every value came from, which is what the panel and
// the startup log show.
console.log("");
console.log("面板看到的是生效的那份，挡着的另放一份");

{
  // 面板只公布那几个设置，这里用其中一个（REQUIRE_API_KEY）做例子。
  // 环境变量钉住它，面板写的那份在库里等着。
  process.env.REQUIRE_API_KEY = "true";
  configFlag("REQUIRE_API_KEY", false);
  configOverride("REQUIRE_API_KEY", "false");

  const { configItems } = await import("../../lib/admin/config.ts");
  const item = configItems().find((i) => i.key === "REQUIRE_API_KEY");
  equal("面板看到的是环境变量的值", item?.value, "true");
  equal("来源是环境变量", item?.source, "environment");
  equal("面板写的那份也在", item?.overrideValue, "false");

  // 先把环境变量撤了，再清：撤了之后它才让位给库里那份。
  delete process.env.REQUIRE_API_KEY;
  configClear("REQUIRE_API_KEY");
  const after = configItems().find((i) => i.key === "REQUIRE_API_KEY");
  equal("环境变量撤了，回到默认值", after?.source, "default");
  equal("库里那份也清掉了", after?.overrideValue, "");
}

const snapshot = configSnapshot();
equal("the snapshot has the settings", snapshot.length >= 3, true);
equal(
  "the snapshot knows the source",
  snapshot.find((s) => s.key === "CHECK_STRING")?.source,
  "environment",
);
equal(
  "the settings are grouped",
  snapshot.find((s) => s.key === "CHECK_STRING")?.group,
  "general",
);

/* ------------------------------------------------------------------ *
 * The panel grouping: the declarations each platform carries
 * ------------------------------------------------------------------ */

// Nothing has registered a platform yet: the settings layer imported above
// knows no vendor, so nothing here assembles a table of prefixes. The grouping
// is a question about the registry, and at this point the answer is "general".
// (The old arrangement answered "minimax" here, from a table in this layer.)
equal("before any platform registers, a vendor key has no vendor panel", groupOf("MINIMAX_CLIENT_ID"), "general");

// Importing the gate queues the registration; the registry is what runs it
// (lib/kinds/index.ts → the composition root). Asking a setting about its panel
// does not: that would pull every platform into any process that reads one
// setting, and those read settings — and the database — while they load.
await import("../../lib/kinds/index.ts");
equal("the settings layer alone does not register anything", groupOf("MINIMAX_CLIENT_ID"), "general");
// Read a vendor's setting before its platform is known to the registry: this is
// what every transport does while it loads.
configString("MINIMAX_CLIENT_ID", "");
platformPlugins();
equal("once the registry has been asked, the same key lands in its platform", groupOf("MINIMAX_CLIENT_ID"), "minimax");
equal(
  "a setting read before its platform registered still lands in its panel",
  configSnapshot().find((s) => s.key === "MINIMAX_CLIENT_ID")?.group,
  "minimax",
);

// A platform that arrives afterwards is still seen: the rules are gathered
// when the question is asked, not into a table built while this layer loaded.
registerPlatformPlugin({
  id: "fake-platform",
  configGroups: [{ prefix: "FAKE_PLATFORM_", group: "fake" }],
});
equal("a platform only has to declare its own rules", groupOf("FAKE_PLATFORM_TOKEN"), "fake");

// Each platform says which panel its settings belong to in its own module. The
// rules are spelled out here so that a declaration that changes turns up as a
// red line rather than as a silently different panel.
const DECLARATIONS: readonly (readonly [string, readonly { prefix?: string; key?: string; group: string }[]])[] = [
  ["minimax", [{ prefix: "MINIMAX_", group: "minimax" }]],
  ["qoder", [{ prefix: "QODER_", group: "qoder" }]],
  ["workbuddy", [{ prefix: "WORKBUDDY_", group: "workbuddy" }]],
  [
    "tokenrhythm",
    [
      { prefix: "TOKENRHYTHM_", group: "tokenrhythm" },
      { prefix: "TOKEN_RHYTHM_", group: "tokenrhythm" },
      { key: "TOKENRHYTHM", group: "tokenrhythm" },
    ],
  ],
  ["sensenova", [{ prefix: "SENSENOVA_", group: "sensenova" }]],
  ["intern-ai", [{ prefix: "INTERN_AI_", group: "intern-ai" }]],
  ["zcode", [{ prefix: "ZCODE_", group: "zcode" }]],
];

section("declarations");
for (const [name, expected] of DECLARATIONS) {
  const rules = platformPluginOf(name)?.configGroups;
  check(`${name} declares the expected rules`, JSON.stringify(rules) === JSON.stringify(expected), JSON.stringify(rules));
}

section("no collisions");
const declaredRules = DECLARATIONS.flatMap(([name]) => [...(platformPluginOf(name)?.configGroups ?? [])]);
const prefixes = declaredRules.flatMap((rule) => ("prefix" in rule ? [rule.prefix] : []));
const keys = declaredRules.flatMap((rule) => ("key" in rule ? [rule.key] : []));
const groups = DECLARATIONS.map(([, rules]) => rules[0].group);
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

// Close the database before removing its directory. On Windows an open file
// cannot be deleted — the removal fails with EPERM — so the handle has to go
// first. On Linux it makes no difference.
const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
fs.rmSync(path.dirname(dbFile), { recursive: true, force: true });
finish();
