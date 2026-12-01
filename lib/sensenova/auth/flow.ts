// lib/sensenova/auth/flow.ts — 登记给 lib/account/login-flow.ts 的那条登录链。
//
// 面板上就是账号密码：没有链接，没有轮询，一次提交就完事。会话在 commit 那一步
// 落库 —— 那是唯一写它的地方。

import { registerLoginFlow, type LoginContext, type LoginTicket, type SubmitInput } from "../../account/login-flow.ts";
import { senseNovaApiKey } from "../config.ts";
import { providerSecretId } from "../../platform/providers.ts";
import { loginSession } from "./login.ts";
import { saveSession, storedAccount, type SenseNovaSession } from "./session.ts";

/** 一次密码登录换回来的东西：会话，加上账号上有没有推理用的 key。 */
export interface SenseNovaLogin {
  session: SenseNovaSession;
  /**
   * 账号上已经有推理用的 key 吗。
   *
   * key 由用户自己在面板上填：登录不再替人建一把（平台只把完整值给一次，
   * 建出来的那把用户既看不到也换不掉）。
   */
  hasKey: boolean;
}

/**
 * SenseNova 的登录链（登记给 lib/account/login-flow.ts）。
 *
 * 面板上就是账号密码：没有链接，没有轮询，一次提交就完事。会话在 commit 那
 * 一步落库 —— 那是唯一写它的地方。
 */
registerLoginFlow<SenseNovaLogin>("sensenova", {
  method: "password",
  label: "账号密码",
  begin: async (_ctx: LoginContext): Promise<LoginTicket> => ({
    method: "password",
    authorizationUrl: "",
    userCode: "",
    expiresAtMs: Date.now() + 5 * 60_000,
    message: "在面板中填写账号与密码，然后点击「登录」。",
    state: {},
  }),
  submit: async (ctx: LoginContext, input: SubmitInput): Promise<SenseNovaLogin> => {
    // 密码不留：会话留着（它就是登录态，没有它就没有会话），下次要密码的时候
    // 再问一次。
    const session = await loginSession(input.username ?? "", input.password ?? "", ctx.accountId, false);
    // 推理用的 key 是用户自己填的：登录不碰它，只说清账号上有没有。
    const hasKey = Boolean(senseNovaApiKey(storedAccount(ctx.accountId)?.apiKey));
    return { session, hasKey };
  },
  // 会话在这里落库：面板那条路只写这一次。
  commit: (ctx: LoginContext, result: SenseNovaLogin): string => {
    saveSession(result.session, ctx.accountId);
    return providerSecretId(ctx.accountId);
  },
});
