// test/upstream/harness-presets.ts - platform rows seeded when the gateway starts
//
//   node --experimental-strip-types test/upstream/harness-presets.ts
//
// Offline: only a local gateway, no upstream calls
// Each case uses its own temp data dir and reads the platform list over the admin API
// The panel's view is the thing being seeded, not a helper internal

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish, section, startGateway, type Gateway } from "../shared/harness.ts";
import { visibleSimulatedClients } from "../../lib/upstream/platform-catalog.ts";

const SERVICE = "/agentfacade.admin.v1.AdminService";

/** Panel-visible platform ids, sorted so sets compare cleanly */
async function platformIds(gw: Gateway): Promise<string[]> {
  const token = fs.readFileSync(path.join(gw.dataDir, "admin-token"), "utf8").trim();
  const res = await fetch(`${gw.base}${SERVICE}/ListUpstreams`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: "{}",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ListUpstreams ${res.status}: ${JSON.stringify(body)}`);
  return ((body as { upstreams?: { id?: string }[] }).upstreams ?? [])
    .map((row) => String(row.id ?? ""))
    .sort();
}

/** One case: temp data dir, gateway, admin read, then wait for the child to exit */
async function caseOf(name: string, presets: string[] | undefined, expected: string[]): Promise<void> {
  section(name);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-presets-"));
  process.env.FACADE_DATA_DIR = dataDir;
  const gw = await startGateway({ dataDir, presets });
  let got: string[] = [];
  try {
    got = await platformIds(gw);
  } finally {
    await gw.stopAndWait();
  }
  const want = [...expected].sort();
  check(`${name}：平台行就是期望的那几条`, got.join(",") === want.join(","), `want ${want.join(",")} got ${got.join(",")}`);
  fs.rmSync(dataDir, { recursive: true, force: true });
}

const visible = visibleSimulatedClients().map((client) => client.id);

await caseOf("省略 presets：一条都不建", undefined, []);
await caseOf("presets: 数组只建 qoder", ["qoder"], visible.filter((id) => id === "qoder"));
await caseOf(
  "presets: 数组建两条",
  ["qoder", "zcode"],
  visible.filter((id) => id === "qoder" || id === "zcode"),
);

finish();
