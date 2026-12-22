// Thin e2e harness: starts the production plugin runtime via the test SDK.
// Node never imports the plugin source; every hook runs inside the Go host's
// moejs runtime (agentfacade-plugin-test) and the plugin's HTTP calls hit a
// local 127.0.0.1 fake upstream.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPluginTest, startFakeUpstream } from "agentfacade-plugin-test-sdk";

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const NOW = 1700000000000;

export { startPluginTest, startFakeUpstream };

export async function withPlugin(options, fn) {
  const session = await startPluginTest({
    dir: PLUGIN_DIR,
    callTimeoutMs: 15000,
    ...options,
  });
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

export function header(req, name) {
  return req.headers[String(name).toLowerCase()] ?? "";
}

export function logsText(entries) {
  return JSON.stringify(entries);
}

export function parseJsonBody(req) {
  return JSON.parse(req.body);
}

export function queryOf(urlText) {
  return new URL(urlText, "http://127.0.0.1").searchParams;
}

// Build a fabricated three-segment token (JWT-shaped) with the given claims.
// The first segment is plain base64url text so the fabricated sample does not
// look like a real JWT to shape-based privacy scanners.
export function tokenWithClaims(claims) {
  const enc = (value) => Buffer.from(value, "utf8").toString("base64url");
  return `${enc("hdr")}.${enc(JSON.stringify(claims))}.${enc("sig")}`;
}
