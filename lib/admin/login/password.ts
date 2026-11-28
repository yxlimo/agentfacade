import { accountFor, errorText } from "./sessions.ts";
import { closePendingLogins } from "./activity.ts";

/* ------------------------------------------------------------------ *
 * 账号密码
 * ------------------------------------------------------------------ */

/** 账号密码登录的结果。 */
export interface PasswordLoginResult {
  ok: boolean;
  message: string;
  /** 凭据的 id。 */
  credentialId: string;
  /** 账号的 id。 */
  accountId: string;
}

/**
 * 用账号密码登录。
 *
 * 账号密码这一登录方式随那几家平台一起退场了：现在能建的平台只有两种方言
 * （用推理 Key）与模拟客户端（各自的登录流，不走这里）。这一条留着是因为面板
 * 上还有这条路径，答复要说清「不支持」，而不是静默失败。
 *
 * account_id 是账号行的 id：登录落在哪一行，凭据就存在哪一行下面。没给就用这个
 * 平台下的第一个账号。
 */
export async function loginWithPassword(input: {
  upstreamId: string;
  accountId: string;
  username: string;
  password: string;
  captchaVerifyParam: string;
  captchaSceneId: string;
  captchaPrefix: string;
  remember: boolean;
}): Promise<PasswordLoginResult> {
  const row = accountFor(input.upstreamId, input.accountId);
  if (!row) {
    return {
      ok: false,
      message: input.accountId ? `没有这个账号：${input.accountId}` : "这个平台还没有账号，请先在面板上新增一个。",
      credentialId: "",
      accountId: "",
    };
  }
  try {
    switch (row.kind) {
      default: {
        const message = `这个账号不支持账号密码登录：${row.alias || row.id}`;
        closePendingLogins(row.id, { ok: false, message });
        return {
          ok: false,
          message,
          credentialId: "",
          accountId: "",
        };
      }
    }
  } catch (e) {
    // 登录没成，那条「正在登录」的记录也得合上：不然面板会一直等一个已经
    // 不会有结果的人。
    closePendingLogins(row.id, { ok: false, message: errorText(e) });
    throw e;
  }
}
