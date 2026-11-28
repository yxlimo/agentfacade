import { loginsOf, updateLogin, type LoginStatus } from "./sessions.ts";

/* ------------------------------------------------------------------ *
 * 查与取消
 * ------------------------------------------------------------------ */

/**
 * 这个账号现在有没有在登录，最近一次是不是被拒了。
 *
 * 传的是账号行的 id：一个平台下有两个账号时，只有一个在登录，另一个不该跟着
 * 显示「正在登录」。
 *
 * 面板要知道「正在登录」（用户在点授权，别催他）和「被拒了」（让人重登，
 * 而不是让人以为「没登录」）。登录会话都在 cache 表里，多进程共享。
 */
export function loginActivity(accountId: string): { loggingIn: boolean; rejected: boolean } {
  let loggingIn = false;
  let latest: LoginStatus | null = null;
  // loginsOf 按时间排，所以最后一个就是最近的那次。
  for (const session of loginsOf(accountId)) {
    // 还在等、但窗口已经过了，就不是「正在登录」了 —— 那次登录早就没戏了。
    // 留着这个状态，面板会一直说「正在登录」，而实际上什么都没在等。
    if (session.status === "pending" && session.expiresAt > 0 && Date.now() > session.expiresAt) {
      // 顺手把它标成过期：下一次来看的人看到的也是「过期」，不是「在等」。
      updateLogin(session.loginId, { status: "expired", message: "登录窗口已过期。" });
      latest = "expired";
      continue;
    }
    if (session.status === "pending") loggingIn = true;
    latest = session.status;
  }
  return { loggingIn, rejected: latest === "failed" };
}

/**
 * 密码这条路不开轮询：登录结束在这里把记录合上，否则面板一直说「正在登录」。
 *
 * 设备流那条路（pollLoop）会自己把记录合上；密码这条路没有轮询，没人替它
 * 合。记录留着 pending，面板就永远停在「正在登录」，额度栏也空着。
 */
export function closePendingLogins(
  accountId: string,
  outcome: { ok: true; credentialId: string } | { ok: false; message: string },
): void {
  for (const session of loginsOf(accountId)) {
    if (session.status !== "pending") continue;
    updateLogin(session.loginId, {
      status: outcome.ok ? "approved" : "failed",
      message: outcome.ok ? "登录完成。" : outcome.message,
      credentialId: outcome.ok ? outcome.credentialId : session.credentialId,
    });
  }
}
