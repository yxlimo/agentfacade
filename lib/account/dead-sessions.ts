// lib/account/dead-sessions.ts — 平台拒过的会话，记在这里。
//
// 为什么在 account：主语是**一个账号的凭据**（这一段会话被平台拒了，重试也只
// 得到同一句回话）。写它的是刷新与凭据探测那几条路（本目录的 session、各家的
// refresh），读它的是登录流程、凭据视图与平台状态判定。
//
// 它一度搬到 lib/core，理由是「写入点分散、读取点横跨几层」—— 那只说了引用的
// 分布，没说这件事属于谁。会话是账号的凭据，所以它属于账号。
//
// 谁在读我（跨目录的值引）：
//   · lib/platform/platform-state/judgment.ts —— 判定 `refused`：一个过期凭据是
//     「过期」还是「被平台拒了」，要人做的事不一样。平台层读账号的凭据事实是
//     设计使然：「这个账号现在能不能用」本来就要读账号。
//   · lib/kinds/shared.ts 与各家的 refresh —— 会话读取与轮换都要知道这一段死没死。

/**
 * Sessions the platform refused to refresh.
 *
 * A refused refresh token is dead for good: every later attempt gets the same
 * answer, and every attempt costs a round trip to the platform. So the refusal
 * is remembered and answered straight away, until a new session arrives — and
 * writing a session clears the note.
 */
const deadSessions = new Map<string, { until: number; reason: string }>();

/** How long a refusal is remembered. */
const DEAD_SESSION_MS = 30 * 60 * 1000;

/** Remember that this session cannot be refreshed. */
export function markSessionDead(id: string, reason: string, ms = DEAD_SESSION_MS): void {
  deadSessions.set(id, { until: Date.now() + ms, reason });
}

/** The refusal of this session, while it is still remembered. */
export function deadSession(id: string): string | null {
  const entry = deadSessions.get(id);
  if (!entry) return null;
  if (Date.now() >= entry.until) {
    deadSessions.delete(id);
    return null;
  }
  return entry.reason;
}

/** Forget the refusal: the operator asked for another try. */
export function clearDeadSession(id: string): void {
  deadSessions.delete(id);
}
