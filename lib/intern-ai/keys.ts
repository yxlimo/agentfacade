// lib/intern-ai/keys.ts — Discovery（端砚）的 API key。
//
// 控制台上的那一套接口：
//
//     GET    {discovery}/api/tokenplan/v1/keys
//     POST   {discovery}/api/tokenplan/v1/keys            body {name}，头 Idempotency-Key
//     PUT    {discovery}/api/tokenplan/v1/keys/{id}       body {name}
//     POST   {discovery}/api/tokenplan/v1/keys/{id}/disable
//     POST   {discovery}/api/tokenplan/v1/keys/{id}/enable
//     DELETE {discovery}/api/tokenplan/v1/keys/{id}
//
// 两条要紧的规矩：
//
//   完整的 key 只在创建的那一次回答里出现（`data.key`），列表里永远是掩码。
//   所以账号要用的那把 key 由用户自己在面板上填，网关不替人建。
//
//   建 key 要带幂等键：同一个键重发一次不会建出两把 key（-15109）。

import crypto from "node:crypto";
import { INTERN_AI_DISCOVERY_BASE } from "./config.ts";
import { consoleApi } from "./platform.ts";
import type { InternAiSession } from "./auth.ts";
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../dialect/json-value.ts";

/** Discovery（TokenPlan）的一把 key。 */
export interface DiscoveryApiKey {
  id: string;
  name: string;
  /** 掩码后的 key（列表里就是这个）。 */
  maskedKey: string;
  /** active / disabled。 */
  status: string;
  createdAt: string | null;
  lastUsedAt: string | null;
  /** 每分钟请求数上限；0 表示不限。 */
  rpmLimit: number;
  /** 决策模型（SystemOne）单独的 RPM 上限；0 表示不限。 */
  decisionRpmLimit: number;
  /** 每分钟 token 上限；0 表示不限。 */
  tpmLimit: number;
  /** 完整的 key：只有创建的那一次回答里有。 */
  plainKey?: string;
}

/** 数字：平台给的可能是字符串，坏的当 0。 */
function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** 时间字段：上游给的是字符串，没给就是 null。 */
function textOrNull(value: unknown): string | null {
  return value === undefined || value === null ? null : String(value);
}

/** 把接口返回的一行读成 Discovery 的 key。 */
export function parseDiscoveryKey(row: unknown): DiscoveryApiKey {
  const record = jsonObjectOf(row);
  return {
    id: String(record?.id ?? ""),
    name: String(record?.name ?? ""),
    maskedKey: String(record?.masked_key ?? ""),
    status: String(record?.status ?? ""),
    createdAt: textOrNull(record?.created_at),
    lastUsedAt: textOrNull(record?.last_used_at),
    rpmLimit: num(record?.rpm_limit),
    decisionRpmLimit: num(record?.decision_rpm_limit),
    tpmLimit: num(record?.tpm_limit),
    plainKey: record?.key ? String(record.key) : undefined,
  };
}

/** Discovery 的 key 列表。 */
export async function listDiscoveryKeys(session: InternAiSession, token: string): Promise<DiscoveryApiKey[]> {
  const data = await consoleApi<unknown>(INTERN_AI_DISCOVERY_BASE, "/api/tokenplan/v1/keys", session, token);
  const record = jsonObjectOf(data);
  const listed = Array.isArray(data) ? data : record?.items;
  const rows = Array.isArray(listed) ? listed : [];
  return rows.map(parseDiscoveryKey);
}

/**
 * 建一把 Discovery 的 key。
 *
 * 幂等键是随机的：同一个键重发不会建出两把 key。平台要是回 -15109（冲突），
 * 那是上一次请求还在路上，重试的时候换一把新的。
 */
export async function createDiscoveryKey(
  session: InternAiSession,
  token: string,
  name: string,
  idempotencyKey?: string,
): Promise<DiscoveryApiKey> {
  const data = await consoleApi<unknown>(INTERN_AI_DISCOVERY_BASE, "/api/tokenplan/v1/keys", session, token, {
    method: "POST",
    body: { name },
    headers: { "Idempotency-Key": idempotencyKey ?? crypto.randomUUID() },
  });
  const record = jsonObjectOf(data);
  const item = jsonObjectOf(record?.item) ?? {};
  // 回答是平的：{id, name, key, masked_key, status, created_at}。
  return parseDiscoveryKey({ ...item, ...(record?.id ? record : {}) });
}

/**
 * 给 Discovery 的 key 改名。
 *
 * 面板还没做 key 管理：这一族接口是前瞻代码，现在只有网关自己与探针在用。
 */
export async function renameDiscoveryKey(
  session: InternAiSession,
  token: string,
  id: string,
  name: string,
): Promise<void> {
  await consoleApi<unknown>(INTERN_AI_DISCOVERY_BASE, `/api/tokenplan/v1/keys/${encodeURIComponent(id)}`, session, token, {
    method: "PUT",
    body: { name },
  });
}

/** 停用 Discovery 的 key。 */
export async function disableDiscoveryKey(session: InternAiSession, token: string, id: string): Promise<void> {
  await consoleApi<unknown>(
    INTERN_AI_DISCOVERY_BASE,
    `/api/tokenplan/v1/keys/${encodeURIComponent(id)}/disable`,
    session,
    token,
    { method: "POST" },
  );
}

/** 重新启用 Discovery 的 key。 */
export async function enableDiscoveryKey(session: InternAiSession, token: string, id: string): Promise<void> {
  await consoleApi<unknown>(
    INTERN_AI_DISCOVERY_BASE,
    `/api/tokenplan/v1/keys/${encodeURIComponent(id)}/enable`,
    session,
    token,
    { method: "POST" },
  );
}

/** 注销 Discovery 的 key。 */
export async function deleteDiscoveryKey(session: InternAiSession, token: string, id: string): Promise<void> {
  await consoleApi<unknown>(
    INTERN_AI_DISCOVERY_BASE,
    `/api/tokenplan/v1/keys/${encodeURIComponent(id)}`,
    session,
    token,
    { method: "DELETE" },
  );
}
