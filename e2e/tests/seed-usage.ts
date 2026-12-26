// tests/seed-usage.ts — 给面板 e2e 铺用量事件（离线测试数据）。
//
//   FACADE_DATA_DIR=<数据目录> node --experimental-strip-types \
//     tests/seed-usage.ts <preset> <upstreamId>
//
// 直接写 usage_event，形状与网关记账落库的一致；事件都在测试自备的
// upstreamId 名下，面板按 upstream 筛选时不会混入别的用例。

import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [preset, upstreamId] = process.argv.slice(2);

if (!process.env.FACADE_DATA_DIR) {
  throw new Error('需要 FACADE_DATA_DIR（这次运行的数据目录）');
}
if (!preset || !upstreamId) {
  throw new Error('用法：seed-usage.ts <sessions-12|sessions-3|sessions-10|subagents-12|primary-routes> <upstreamId>');
}

const pad = (n: number) => String(n).padStart(2, '0');

function tokensFor(index: number): { promptTokens: number; completionTokens: number } {
  return { promptTokens: (13 - index) * 1000, completionTokens: index * 10 };
}

function event(
  index: number,
  extra: {
    sessionId: string;
    sessionName?: string;
    parentSessionId?: string;
    agentName?: string;
    agent?: string;
    agentModel?: string;
    upstreamModel?: string;
    promptTokens?: number;
    completionTokens?: number;
  },
) {
  const fallback = tokensFor(index);
  const promptTokens = extra.promptTokens ?? fallback.promptTokens;
  const completionTokens = extra.completionTokens ?? fallback.completionTokens;
  return {
    upstreamId,
    upstreamModel: extra.upstreamModel ?? 'e2e-model',
    agentModel: extra.agentModel ?? 'e2e-agent-model',
    agent: extra.agent ?? 'e2e-top',
    sessionId: extra.sessionId,
    sessionName: extra.sessionName ?? '',
    parentSessionId: extra.parentSessionId ?? '',
    agentName: extra.agentName ?? '',
    client: '',
    ok: 1,
    status: 200,
    promptTokens,
    completionTokens,
    reasoningTokens: 0,
    latencyMs: 42,
    error: '',
  };
}

let events: ReturnType<typeof event>[];
switch (preset) {
  case 'sessions-12':
    events = Array.from({ length: 12 }, (_, i) => event(i + 1, {
      sessionId: `ses_e2etop-s${pad(i + 1)}`,
      sessionName: `e2e-top e2etop-s${pad(i + 1)}`,
    }));
    break;
  case 'sessions-3':
    // 这一组故意不带 session_name：钉住「缺名显示未命名会话 + 头尾省略 id」。
    events = Array.from({ length: 3 }, (_, i) => event(i + 1, { sessionId: `ses_e2etop3-s${pad(i + 1)}` }));
    break;
  case 'sessions-10':
    events = Array.from({ length: 10 }, (_, i) => event(i + 1, {
      sessionId: `ses_e2etop10-s${pad(i + 1)}`,
      sessionName: `e2e-top e2etop10-s${pad(i + 1)}`,
    }));
    break;
  case 'subagents-12':
    events = Array.from({ length: 12 }, (_, i) =>
      event(i + 1, {
        sessionId: `ses_e2e4-s${pad(i + 1)}`,
        sessionName: `w${pad(i + 1)} · e2e4-s${pad(i + 1)}`,
        parentSessionId: `ses_e2e4-p${pad(i + 1)}`,
        agentName: `w${pad(i + 1)}`,
        agent: 'e2e-sub',
      }),
    );
    break;
  case 'primary-routes':
    // 按主路由卡片用：同一 agent_model（主路由 alias）下两个上游模型应并成一桶；
    // e2e-route-plain 没有已发布模型（标签回退 alias 本身）；空 agent_model 归「未知」。
    // 令牌总量定排序：alpha 5150 > plain 1010 > beta 440 > 未知 110。
    events = [
      event(1, { sessionId: 'ses_primaryroute-a1', agentModel: 'e2e-route-alpha', upstreamModel: 'e2e-upstream-a', promptTokens: 3000, completionTokens: 100 }),
      event(2, { sessionId: 'ses_primaryroute-a2', agentModel: 'e2e-route-alpha', upstreamModel: 'e2e-upstream-b', promptTokens: 2000, completionTokens: 50 }),
      event(3, { sessionId: 'ses_primaryroute-p1', agentModel: 'e2e-route-plain', upstreamModel: 'e2e-upstream-a', promptTokens: 1000, completionTokens: 10 }),
      event(4, { sessionId: 'ses_primaryroute-b1', agentModel: 'e2e-route-beta', upstreamModel: 'e2e-upstream-c', promptTokens: 400, completionTokens: 40 }),
      event(5, { sessionId: 'ses_primaryroute-u1', agentModel: '', upstreamModel: 'e2e-upstream-a', promptTokens: 100, completionTokens: 10 }),
    ];
    break;
  default:
    throw new Error(`不认识的形状：${preset}`);
}

const db = new DatabaseSync(path.join(process.env.FACADE_DATA_DIR, 'agentfacade.db'));
const insert = db.prepare(
  `INSERT INTO usage_event
   (ts, day, hour, upstream_id, upstream_model, agent_model, agent, session_id,
    parent_session_id, session_name, agent_name, client, ok, status,
    prompt_tokens, completion_tokens, reasoning_tokens, latency_ms, error)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
db.exec('BEGIN');
try {
  for (const [i, item] of events.entries()) {
    const at = new Date(Date.now() - (events.length - i) * 1000);
    const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
    insert.run(
      at.getTime(),
      day,
      at.getHours(),
      item.upstreamId,
      item.upstreamModel,
      item.agentModel,
      item.agent,
      item.sessionId,
      item.parentSessionId,
      item.sessionName,
      item.agentName,
      item.client,
      item.ok,
      item.status,
      item.promptTokens,
      item.completionTokens,
      item.reasoningTokens,
      item.latencyMs,
      item.error,
    );
  }
  db.exec('COMMIT');
} finally {
  db.close();
}

console.log(JSON.stringify({ preset, upstream: upstreamId, seeded: events.length }));
