// lib/sensenova/auth/pkce.ts — OAuth2 的 PKCE 一对值。

import crypto from "node:crypto";

/** PKCE 的一对值。 */
export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

/**
 * 造一对 PKCE 值。
 *
 * challenge 是 verifier 的 SHA-256，base64url（不是 base64：URL 里要能直接放）。
 */
export function pkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(50).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}
