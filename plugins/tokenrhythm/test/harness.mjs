// plugins/tokenrhythm/test/harness.mjs — SDK-only thin wrapper around the real
// AgentFacade plugin test runner. Node orchestrates and asserts; the plugin
// itself only ever runs inside the Go host runtime (never imported here).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPluginTest, startFakeUpstream } from "agentfacade-plugin-test-sdk";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = path.resolve(HERE, "..");
const FIXTURE_DIR = path.join(HERE, "fixtures");

export function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8"));
}

export function readFixtureText(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8");
}

export async function withPlugin(options, fn) {
  const session = await startPluginTest({ dir: PLUGIN_DIR, ...options });
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

export async function assertLogsClean(session, secrets) {
  const entries = await session.logs();
  const joined = JSON.stringify(entries);
  for (const secret of secrets ?? []) {
    if (!secret) continue;
    assert.ok(
      !joined.includes(secret),
      "plugin logs must not contain credentials or cookies",
    );
  }
  return entries;
}

export { startFakeUpstream };
