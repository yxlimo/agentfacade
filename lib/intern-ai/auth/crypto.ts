// lib/intern-ai/auth/crypto.ts — 登录密码的加密：公钥包成 PEM，再 RSA 加密。

import crypto from "node:crypto";

/**
 * 把服务端的裸 base64 公钥包成 PEM。
 *
 * 服务端给的是 DER 的 base64（1024 位 RSA），不是 PEM。Node 的 crypto 只认
 * PEM，所以这里补上头尾。JSEncrypt 那一版是自己补的。
 */
export function pemFromRawPublicKey(raw: string): string {
  const body = raw.trim();
  if (body.includes("BEGIN")) return body;
  return `-----BEGIN PUBLIC KEY-----\n${body.replace(/(.{64})/g, "$1\n").trim()}\n-----END PUBLIC KEY-----`;
}

/**
 * 加密密码。
 *
 * 平台的做法是 RSA(PKCS#1 v1.5) 加密 `{账号}||{密码}{unix 秒}`，base64。
 * 账号也一起加密，是为了不把手机号明文发出去。
 *
 * 时间戳在里面，是服务端用来做时效校验的。
 */
export function encryptSecret(pubKeyPem: string, account: string, secret: string, nowMs = Date.now()): string {
  const plain = `${account}||${secret}${Math.floor(nowMs / 1000)}`;
  return crypto
    .publicEncrypt({ key: pubKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(plain))
    .toString("base64");
}
