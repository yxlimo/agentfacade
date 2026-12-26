// tests/seed-oauth-session.ts — 给面板 e2e 的 MCP oauth 账号写一份会话行（离线测试数据）。
//
//   FACADE_DATA_DIR=<数据目录> node --experimental-strip-types \
//     tests/seed-oauth-session.ts <accountId> <fresh|expired>
//
// 只把 `session:provider:<accountId>` 这行 secret 写进库，形状与插件真实保存的会话一致；
// 令牌是编造的样例。expired 时把 expiresAtMs 放到过去，用来钉住「会话过期但仍保存时
// 服务器仍应列出」这一契约（运行期过期不得让条目从公开列表消失）。
// 账号行由测试用 admin RPC 建好，这里不建账号、不改开关。

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [accountId, mode] = process.argv.slice(2);

if (!process.env.FACADE_DATA_DIR) {
  throw new Error('需要 FACADE_DATA_DIR（这次运行的数据目录）');
}
if (!accountId || (mode !== 'fresh' && mode !== 'expired')) {
  throw new Error('用法：seed-oauth-session.ts <accountId> <fresh|expired>');
}

const now = Date.now();
const expiresAtMs = mode === 'expired' ? now - 60 * 60 * 1000 : now + 365 * 24 * 3600 * 1000;

const session = {
  schemaVersion: 1,
  accessToken: 'sk-TESTONLY-OAUTH-SESSION-TOKEN', // privacy:allow — 编造的样例
  refreshToken: 'sk-TESTONLY-OAUTH-REFRESH-TOKEN', // privacy:allow — 编造的样例
  tokenType: 'Bearer',
  expiresAtMs,
  generation: 1,
  loginAtMs: now - 60 * 60 * 1000,
  refreshedAtMs: now - 60 * 60 * 1000,
};

const db = new DatabaseSync(path.join(process.env.FACADE_DATA_DIR, 'agentfacade.db'));
db.prepare(
  `INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, 'session', ?, ?)
   ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, data = excluded.data, updated_at = excluded.updated_at`,
).run(`session:provider:${accountId}`, JSON.stringify(session), now);
db.close();

console.log(JSON.stringify({ account: accountId, mode }));
