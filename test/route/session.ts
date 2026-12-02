// test/route/session.ts — 账号会话的写与读（lib/account/session.ts）。
//
//   node --experimental-strip-types test/route/session.ts
//
// 这个文件的主体是 lib/account/session.ts：登录要能覆盖、刷新里的旧代次不能覆盖、
// 平台拒了这份会话的结论要能被新会话作废。它的镜像路径应该是 test/account/session.ts ——
// 那个落点在本目录之外，本次归位没有越界写它。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { check, finish } from "../shared/harness.ts";
// A data directory of its own: the tests below write sessions, and what they
// write must not be there when the next run starts.
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "session-check-"));



console.log("");
console.log("写会话：登录要能覆盖，刷新里的旧代次不能覆盖");

/** 写进去的那份会话：这个用例只关心代次与访问令牌。 */
interface WrittenSession {
  accessToken?: string;
  refreshToken?: string;
  generation?: number;
  loginAtMs?: number;
}

{
  const { writeSession, readSession } = await import("../../lib/account/session.ts");
  const id = "session:provider:test-write";

  // 一次登录的成果（第 1 代）。
  writeSession(id, { accessToken: "a1", refreshToken: "r1", generation: 1, loginAtMs: 1000 });
  check("写进去了", readSession<WrittenSession>(id)?.generation === 1, String(readSession<WrittenSession>(id)?.generation));

  // 同一次登录里刷新了一次：第 2 代，比第 1 代新。
  writeSession(id, { accessToken: "a2", refreshToken: "r2", generation: 2, loginAtMs: 1000 });
  check("同一次登录的下一代写进去了", readSession<WrittenSession>(id)?.generation === 2, String(readSession<WrittenSession>(id)?.generation));

  // 并发的另一个刷新：第 1 代（更旧），不该覆盖第 2 代。
  writeSession(id, { accessToken: "a3", refreshToken: "r3", generation: 1, loginAtMs: 1000 });
  check("旧代次没有覆盖新的", readSession<WrittenSession>(id)?.generation === 2, String(readSession<WrittenSession>(id)?.generation));

  // 重新登录：登录时刻更晚，哪怕代次又从 1 开始，也要写进去。
  writeSession(id, { accessToken: "a4", refreshToken: "r4", generation: 1, loginAtMs: 2000 });
  check("重新登录写进去了", readSession<WrittenSession>(id)?.generation === 1 && readSession<WrittenSession>(id)?.accessToken === "a4",
    JSON.stringify(readSession<WrittenSession>(id)));
}

console.log("");
console.log("新会话到货，作废的结论也作废");

{
  // lib/account/session.ts 里「平台拒了这份会话」的记号叫 markSessionDead / deadSession
  // （旧名 markCredentialRefused 已经不在了）。
  const { writeSession, markSessionDead, deadSession } = await import("../../lib/account/session.ts");
  const id = "session:provider:test-refused";

  // 探测到平台拒了这个凭据。
  markSessionDead(id, "上游拒绝了这个令牌");
  check("记下了", deadSession(id) !== null, String(deadSession(id)));

  // 新会话到货。
  writeSession(id, { accessToken: "a1", refreshToken: "r1", generation: 1, loginAtMs: 3000 });
  check("新会话把那个结论作废了", deadSession(id) === null, String(deadSession(id)));
}

finish();
