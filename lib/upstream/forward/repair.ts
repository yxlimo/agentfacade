import crypto from "node:crypto";
import type { Json } from "../../core/json.ts";
import { jsonAt, jsonObjectOf, type JsonValue } from "../../dialect/json-value.ts";

/**
 * Fix the message_start frame of an upstream Anthropic stream.
 *
 * The upstream may send a message_start whose `message` is missing or null.
 * Clients read `message.usage` from that frame, so a null there crashes the
 * client on the spot and the whole answer is lost — nothing else in the
 * stream matters then. So a minimal legal message is filled in: the numbers
 * in it are zeros, because the upstream never sent any.
 */
export function repairMessageStart(json: string, model: string): { json: string; repaired: boolean };
export function repairMessageStart(json: Json, model: string): { json: Json; repaired: boolean };
export function repairMessageStart(json: JsonValue, model: string): { json: JsonValue; repaired: boolean };
export function repairMessageStart(json: JsonValue, model: string): { json: JsonValue; repaired: boolean } {
  const record = jsonObjectOf(json);
  if (!record || Array.isArray(json)) return { json, repaired: false };
  const message = jsonAt(json, "message");
  const messageRecord = jsonObjectOf(message);
  if (messageRecord && !Array.isArray(message)) {
    messageRecord.model = model;
    return { json, repaired: false };
  }
  record.message = {
    id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  return { json, repaired: true };
}



