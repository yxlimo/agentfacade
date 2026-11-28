import {
  importToken as importInternAiToken,
  storedAccount as storedInternAiAccount,
} from "../../intern-ai/auth.ts";
import { exchangeCode as exchangeInternAiCode } from "../../intern-ai/auth.ts";
import { internAiDiscoveryKey } from "../../intern-ai/config.ts";
import { providerSecretId } from "../../credential-ids.ts";
import type { PasswordLoginResult } from "./password.ts";

/* ------------------------------------------------------------------ *
 * 换码与导入
 * ------------------------------------------------------------------ */

/**
 * 这个账号上已经有推理用的 key 吗。
 *
 * key 由用户自己在面板上填（面板上的 setProviderKeys）：导入登录态不碰它。
 */
function internAiHasKey(accountId: string): boolean {
  return Boolean(internAiDiscoveryKey(storedInternAiAccount(accountId)?.discoveryKey));
}

/**
 * 用浏览器里拿到的授权码换凭据。
 *
 * 只有 intern-ai 有这条路（而且不建议：那个页面换完就把地址栏里的 code
 * 抹掉了）。
 */
export async function exchangeLoginCode(input: {
  upstreamId: string;
  accountId: string;
  code: string;
}): Promise<PasswordLoginResult> {
  if (input.upstreamId !== "intern-ai") {
    return { ok: false, message: `这个平台不使用授权码：${input.upstreamId}`, credentialId: "", accountId: "" };
  }
  if (!input.code.trim()) {
    return { ok: false, message: "缺少授权码。", credentialId: "", accountId: "" };
  }
  // 换 token 走 Discovery（端砚）那个应用。
  const token = await exchangeInternAiCode(input.code.trim());
  importInternAiToken(token);
  return {
    ok: true,
    message: internAiHasKey(input.accountId)
      ? "凭据已更新，推理用的 key 已就绪。"
      : "凭据已更新。账号上没有推理用的 API key，请在面板上填一把。",
    credentialId: providerSecretId(input.accountId),
    accountId: input.accountId,
  };
}

/**
 * 导入浏览器里拿到的 token。
 *
 * intern-ai 的 uaa-token 就是这么来的：人机校验要人点，那就让人在浏览器里点
 * 完，把 token 拿过来存上。
 */
export async function importLoginToken(input: {
  upstreamId: string;
  accountId: string;
  token: string;
}): Promise<PasswordLoginResult> {
  if (input.upstreamId !== "intern-ai") {
    return { ok: false, message: `这个平台不使用回填 token：${input.upstreamId}`, credentialId: "", accountId: "" };
  }
  if (!input.token.trim()) {
    return { ok: false, message: "缺少 token。", credentialId: "", accountId: "" };
  }
  importInternAiToken(input.token.trim());
  return {
    ok: true,
    message: internAiHasKey(input.accountId)
      ? "凭据已导入，推理用的 key 已就绪。"
      : "凭据已导入。账号上没有推理用的 API key，请在面板上填一把。",
    credentialId: providerSecretId(input.accountId),
    accountId: input.accountId,
  };
}
