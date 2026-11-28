// lib/qoder/legacy.ts — Qoder's own (COSY) protocol.
//
// The file keeps its name because the upstream and the CLI call it that, but it
// is no longer one of two: the official client 1.1.86 has no other protocol —
// its host table dropped the OpenAI-dialect host, and its `model_server_transport`
// gate defaults to off. Both regions serve this one (global `api2.qoder.sh`,
// China `gateway.qoder.com.cn`), and both accept the plain and the version-pinned
// model keys on it.
//
// What it costs is a signed request:
//
//   temp_key  = 16 bytes
//   cosy_key  = base64(RSA-PKCS1v15(server public key, temp_key))
//   info      = base64(AES-128-CBC-PKCS7(identity json, temp_key))
//   payload   = base64(sorted json of {cosyVersion, ideVersion, info, requestId, version})
//   signature = md5(payloadB64 \n cosy_key \n cosy_date \n body \n path-without-/algo)
//   Authorization: Bearer COSY.<payloadB64>.<signature>
//
// The body itself is Qoder's own base64: the standard alphabet is rearranged in
// thirds and then mapped onto a custom alphabet.
//
// The identity is the device-flow token. The `security_oauth_token` field is
// where Qoder's own CLI puts its `dt-` token, so no separate personal token is
// needed — which is the one thing the published Python implementations cannot do.
//
// The response is a private SSE format: each frame is
// `data:{"headers":…,"body":"<json string>"}`, where the inner JSON is a regular
// OpenAI chat completion chunk. Errors arrive as their own frames.
//
// The implementation sits next door: lib/qoder/legacy/request.ts signs and
// sends the request, lib/qoder/legacy/frames.ts unwraps the private SSE frames.
// This file stays the entry point, so the callers keep their import path.

export { legacyChatCompletion } from "./legacy/request.ts";
export { readLegacyFrames } from "./legacy/frames.ts";
export type { LegacyFrame } from "./legacy/frames.ts";
