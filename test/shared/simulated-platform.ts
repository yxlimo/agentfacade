// test/shared/simulated-platform.ts — create the platform row an offline test needs.
//
// Tests add accounts and credentials by platform id. Nothing seeds simulated
// client rows at startup anymore, so the test has to create the row itself and
// take its identity from the same catalog the product uses. One copy of this
// rule keeps test rows from drifting away from the product's platform ids.

import { createOpenPlatform } from "../../lib/platform/open-platforms.ts";
import { isSimulatedClientId, SIMULATED_CLIENTS } from "../../lib/upstream/platform-catalog.ts";

/** The catalog facts an RPC caller sends to AddPlatform. */
export function simulatedPlatformInput(id: string): { id: string; label: string; baseUrl: string; kind: string } {
  if (!isSimulatedClientId(id)) {
    throw new Error(`${id} is not a simulated client id`);
  }
  const preset = SIMULATED_CLIENTS.find((client) => client.id === id);
  if (!preset) {
    throw new Error(`${id} is not in the simulated client catalog`);
  }
  return { id, label: preset.label, baseUrl: "", kind: preset.kind };
}

/** Make sure a simulated client's platform row exists before addAccount uses it. */
export function ensureSimulatedPlatform(id: string): void {
  const created = createOpenPlatform(simulatedPlatformInput(id));
  // Re-running a test against the same data directory keeps the row.
  if (!created.ok && created.code !== "PLATFORM_ALREADY_EXISTS") {
    throw new Error(`cannot create platform ${id}: ${created.message}`);
  }
}
