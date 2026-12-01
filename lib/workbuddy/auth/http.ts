import { createHash, randomBytes, randomUUID } from "node:crypto";
import { uuidv7, uuidv7Hex } from "../../core/ids.ts";
import { cliFetch } from "../../core/http.ts";
import { configString } from "../../system/config.ts";
import { deriveDeviceIdentity, deviceSalt } from "../../upstream/device-identity.ts";
import { ENDPOINTS } from "./endpoints.ts";
import { DESKTOP_VERSION_CN } from "./shared.ts";
import { dataDir, type WorkBuddySession } from "./session.ts";
import type { Json } from "../../core/json.ts";

interface JsonResponse {
  status: number;
  body: Json | null;
}

export async function requestJson(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<JsonResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 30000);
  // 调用方也可能给一个闸（刷新那一步的超时）：两个都响才算完。
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  try {
    const res = await cliFetch(url, { ...init, signal });
    const text = await res.text();
    let body: Json | null = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { raw: text.slice(0, 300) };
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The headers the auth endpoints carry.
 *
 * The four `X-No-` headers tell the server to ignore whatever global identity
 * it would otherwise use, so the login is about this account and not about
 * whoever is logged in elsewhere. The official client sends them, and the
 * server may answer about the wrong account without them.
 */
export function authHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "User-Agent": `WorkBuddy/${DESKTOP_VERSION_CN}`,
    "X-No-Authorization": "true",
    "X-No-User-Id": "true",
    "X-No-Enterprise-Id": "true",
    "X-No-Department-Info": "true",
  };
}

/**
 * The host of an endpoint.
 *
 * The base is one of our own constants, so this never fails — but a header
 * is not worth an exception over.
 */
export function hostOf(base: string): string {
  try {
    return new URL(base).host;
  } catch {
    return "";
  }
}

/**
 * The identity headers a chat request carries. They describe the official CLI:
 * the account, the conversation, and a trace.
 */

/**
 * The device id the simulated client sends.
 *
 * It is the account's own fingerprint, so two accounts never look like they
 * sit on one machine.
 */
export function workbuddyDeviceId(session: WorkBuddySession): string | undefined {
  if (!session.uid) return undefined;
  return deriveDeviceIdentity(session.uid, deviceSalt(dataDir())).machineId;
}

/**
 * The headers every call to the account's API carries.
 *
 * The chat call adds the agent, IDE and trace headers on top of these; the
 * growth centre does not need them, but it needs the same identity.
 */
export function accountHeaders(
  session: WorkBuddySession,
  opts: { chat?: boolean } = {},
): Record<string, string> {
  const deviceId = workbuddyDeviceId(session);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    "X-User-Id": session.uid || "anonymous",
    "X-Domain": session.domain,
    ...(deviceId ? { "X-Device-Id": deviceId } : {}),
  };
  if (opts.chat) {
    // The model request is not the account's own API: the simulated client
    // sends neither the device id nor the domain there — the device id belongs
    // to the sandbox SDK.
    delete headers["X-Device-Id"];
  }
  return headers;
}

/**
 * The headers a chat request carries.
 *
 * This is the DESK set, not the CLI set: the official client's VLM gateway
 * rebuilds the identity before the request leaves the machine
 * (`buildVlmGatewayHeaders` + `applyGatewayHeaders` in main/server.js), and
 * what the upstream sees is that rebuilt set. The values, their names
 * (including casing) and the order here come from
 * docs/workbuddy/FINDINGS.md §1.1 — do not add a header the desktop does not
 * send, and do not drop one it does.
 *
 * Session ids, and what each one belongs to:
 *
 *   X-Conversation-ID          the conversation, uuid v7 with dashes, the same
 *                              on every turn of that conversation, across
 *                              restarts
 *   X-Conversation-Request-ID  one turn, uuid v7 without dashes (the client
 *                              checks this shape itself)
 *   X-Conversation-Message-ID  one request, randomUUID (v4, with dashes)
 *   X-Request-ID               one request, randomUUID, a *different* one
 *   acp-connection-id          one connection, fixed for as long as the
 *                              conversation lives
 */
export function chatHeaders(
  session: WorkBuddySession,
  opts: { conversationId?: string; turnRequestId?: string } = {},
): Record<string, string> {
  const trace = randomBytes(16).toString("hex");
  const span = randomBytes(8).toString("hex");
  const parentSpan = randomBytes(8).toString("hex");
  // The official client's own generator is randomUUID for these two, and they
  // are two different ids.
  const messageId = randomUUID();
  const requestId = randomUUID();
  const conversationId = opts.conversationId ?? uuidv7();
  const turnRequestId = opts.turnRequestId ?? uuidv7Hex();

  const headers: Record<string, string> = {
    // Identity: buildVlmGatewayHeaders runs first, so these come first.
    ...(session.uid ? { "X-User-Id": session.uid } : {}),
    ...(session.enterpriseId
      ? { "X-Enterprise-Id": session.enterpriseId, "X-Tenant-Id": session.enterpriseId }
      : {}),
    ...(session.domain ? { "X-Domain": session.domain } : {}),
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": DESKTOP_VERSION_CN,
    "X-Private-Data": "true",
    // The desktop's own version twice, and nothing else — no CLI segment here.
    "User-Agent": `WorkBuddy/${DESKTOP_VERSION_CN} WorkBuddy/${DESKTOP_VERSION_CN}`,

    // Then applyGatewayHeaders overwrites the request identity.
    Accept: "application/json",
    "Content-Type": "application/json",
    "x-requested-with": "XMLHttpRequest",
    "X-Conversation-ID": conversationId,
    "X-Conversation-Request-ID": turnRequestId,
    "acp-connection-id": acpConnectionIdFor(conversationId),
    "X-Conversation-Message-ID": messageId,
    "X-Request-ID": requestId,
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "x-codebuddy-request": "1",

    // Then the trace family.
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1-${randomBytes(8).toString("hex")}`,
    "X-B3-TraceId": trace,
    "X-B3-ParentSpanId": parentSpan,
    "X-B3-SpanId": span,
    "X-B3-Sampled": "1",
    "X-Trace-ID": trace,

    // And the two the VLM upstream sets last.
    "Accept-Encoding": "identity",
    Authorization: `Bearer ${session.accessToken}`,
  };
  return headers;
}

/**
 * The connection id of a conversation.
 *
 * The official client mints one uuid per VLM session and reuses it for every
 * request of that session. A conversation is that session, so the id is
 * derived from its id: the same conversation always gets the same connection
 * id, and two conversations never share one.
 */
export function acpConnectionIdFor(conversationId: string): string {
  const digest = createHash("sha256").update(`acp:${conversationId}`).digest();
  const hex = digest.toString("hex");
  // Shaped like a uuid v7, which is what randomUUID would have produced of it.
  const version = ((digest[6] & 0x07) | 0x07).toString(16);
  const variant = ((digest[7] & 0x03) | 0x08).toString(16);
  const id = `${hex.slice(0, 12)}${version}${hex.slice(13, 16)}${variant}${hex.slice(17, 32)}`;
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

/** The chat endpoint of the account's own domain. */
export function chatBase(session: WorkBuddySession): string {
  // The override is what the mock server is reached through; without it the
  // account's own domain is used.
  const override = configString("WORKBUDDY_CHAT_BASE", "").replace(/\/+$/, "");
  if (override) return override;
  const host = session.domain || ENDPOINTS[session.region].base.replace(/^https?:\/\//, "");
  return `https://${host}`;
}
