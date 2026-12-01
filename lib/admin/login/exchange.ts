// lib/admin/login/exchange.ts — 授权码换凭据、回填 token：通用分派。
//
// 这两条路原来是平台专属的，逻辑内联在这里。现在能力由平台在自己的
// 登录链上登记（lib/account/login-flow.ts 的 exchangeCode / importToken），这一层
// 只问「这个平台有没有这个能力」，不认平台名：新平台登记了能力就能用，
// 不用改这里。
//
// 平台没有登记该能力时，报「这个平台不使用授权码/回填 token」—— 那是能力
// 缺失，不是平台名不对。空串校验留在分派之前：带着空码去问上游，只会换来
// 一句看不懂的上游错误。

import { loginFlowOf, type LoginContext, type LoginOutcome } from "../../account/login-flow.ts";

/** 照密码登录那条路的造法：平台即上游，没有地区的平台 region 留空串。 */
function ctxOf(input: { upstreamId: string; accountId: string }): LoginContext {
  return { accountId: input.accountId, platform: input.upstreamId, region: "" };
}

/** 没有这个能力时的回答：空凭据、空账号，面板只显示那句话。 */
function noCapability(upstreamId: string, kind: "授权码" | "回填 token"): LoginOutcome {
  return { ok: false, message: `这个平台不使用${kind}：${upstreamId}`, credentialId: "", accountId: "" };
}

/**
 * 用浏览器里拿到的授权码换凭据。
 *
 * 平台自己登记了 exchangeCode 能力就交给它；没有就报能力缺失。
 */
export async function exchangeLoginCode(input: {
  upstreamId: string;
  accountId: string;
  code: string;
}): Promise<LoginOutcome> {
  const flow = loginFlowOf(input.upstreamId);
  if (!flow?.exchangeCode) {
    return noCapability(input.upstreamId, "授权码");
  }
  if (!input.code.trim()) {
    return { ok: false, message: "缺少授权码。", credentialId: "", accountId: "" };
  }
  return flow.exchangeCode(ctxOf(input), input.code.trim());
}

/**
 * 导入浏览器里拿到的 token。
 *
 * 平台自己登记了 importToken 能力就交给它；没有就报能力缺失。
 */
export async function importLoginToken(input: {
  upstreamId: string;
  accountId: string;
  token: string;
}): Promise<LoginOutcome> {
  const flow = loginFlowOf(input.upstreamId);
  if (!flow?.importToken) {
    return noCapability(input.upstreamId, "回填 token");
  }
  if (!input.token.trim()) {
    return { ok: false, message: "缺少 token。", credentialId: "", accountId: "" };
  }
  return flow.importToken(ctxOf(input), input.token.trim());
}
