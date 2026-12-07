// lib/account/auth-log.ts — the credential audit trail.
//
// 为什么在 account：主语是**凭据这件事的审计记录** —— 登录、刷新、被拒、读不出
// 来。写在数据卷里（容器重建之后 `docker logs` 就没了，这份还在），所以它属于
// 「账号与凭据」这一块，而不是某个平台的某一格状态。
//
// 它一度搬到 lib/core，理由是「写它只要一个目录，读它的人横跨几层」—— 又是把
// 引用分布当了归属。要记的是凭据事件，所以它属于账号。
//
// 谁在读我（跨目录的值引）：
//   · lib/platform/platform-state/judgment.ts —— 读凭据失败时记一行。平台状态判定
//     读账号的凭据事实是设计使然（判定的主语就是「这个账号现在能不能用」）。
//   · 各家的登录/刷新件、lib/admin 的登录与会话管理、lib/account/session.ts。

import fs from "node:fs";
import path from "node:path";
import { log } from "../core/log.ts";

/**
 * Append a line to `auth.log` in the given data directory, and echo it to stdout.
 *
 * The file lives in the data volume, so it outlives a container rebuild — `docker
 * logs` does not. Credential trouble is exactly the thing you want to be able to
 * read after the fact: a refresh that returns a token the gateway then rejects
 * leaves no trace in the container log once the container is replaced.
 *
 * `toStdout` is false for the lines whose detail carries something identifying
 * (an upstream's rejection body can name the account, and the account id says
 * which one it was). The detail still goes into the file — that is where it is
 * meant to be read — but stdout is the container log, which is copied around and
 * thrown away; it must not carry it. So the identifying part goes into the
 * detail, not into the event: with `toStdout: false` only the event is echoed.
 */
export function authLog(dir: string, event: string, detail = "", options: { toStdout?: boolean } = {}): void {
  const suffix = detail ? ` ${detail}` : "";
  const line = `${new Date().toISOString()} ${event}${suffix}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "auth.log"), `${line}\n`);
  } catch {
    /* logging must never break a request */
  }
  const shown = options.toStdout === false ? event : `${event}${suffix}`;
  log.info(`[AUTH] ${shown}`);
}
