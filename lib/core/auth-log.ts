// lib/core/auth-log.ts — the credential audit trail.
//
// 为什么在 core：写 auth.log 这件事只依赖数据目录，读它的人却分布在几层 ——
// 平台状态判定（lib/platform/platform-state/judgment.ts）、登录流程、管理接口、
// 各平台自己的登录件。放在 lib/account/ 里的话，判定那一层为了记一行日志就得
// 反过来引 account，账就倒了。

import fs from "node:fs";
import path from "node:path";
import { log } from "./log.ts";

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
