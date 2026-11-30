// lib/store/secrets.ts — secrets 表：网关持有的每一段秘密。
//
// 从 store.ts 原样搬来。读侧「读不出的行当没有」，写侧整体覆盖 —— 会话、key、
// 门户凭据、盐都在这一张表里，按 id 的前缀区分归属。

import { store } from "./connection.ts";

/** What kind of secret a row holds. */
export type SecretKind = "session" | "key" | "account" | "salt";

export interface SecretRow {
  id: string;
  kind: string;
  /**
   * 存的是一段 JSON 快照，形状随 kind 而定（会话、key、门户凭据各不相同）。
   * 这里只保证它是「从 JSON 里读出来的东西」，字段由调用方自己收窄。
   */
  data: unknown;
  updatedAt: number;
}
/**
 * secrets 表的一行原样：列名就是库里那些，值类型不猜。
 *
 * 字段依据 lib/store/schema.ts 的 CREATE TABLE secrets：
 * id / kind / data / updated_at。
 */
interface SecretDbRow {
  id: unknown;
  kind: unknown;
  data: unknown;
  updated_at: unknown;
}

/** Read a secret; a broken row counts as no secret. */
export function getSecret<T>(id: string): T | null {
  const row = store().prepare("SELECT data FROM secrets WHERE id = ?").get(id) as
    | { data?: string }
    | undefined;
  if (!row?.data) return null;
  try {
    const parsed = JSON.parse(row.data);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as T;
  } catch {
    return null;
  }
}

/** Write a secret. */
export function setSecret(id: string, kind: SecretKind, data: unknown): void {
  store()
    .prepare(
      "INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, data = excluded.data, " +
        "updated_at = excluded.updated_at",
    )
    .run(id, kind, JSON.stringify(data), Date.now());
}

/** Forget a secret — the way back to a fresh login. */
export function deleteSecret(id: string): void {
  store().prepare("DELETE FROM secrets WHERE id = ?").run(id);
}

/** Every secret whose id starts with the prefix. */
export function listSecrets(prefix = ""): SecretRow[] {
  const rows = store()
    .prepare("SELECT id, kind, data, updated_at FROM secrets WHERE id LIKE ? ORDER BY id")
    // SAFETY: SELECT 的列与 SecretDbRow 逐列对上；node:sqlite 的 all() 返回
    // Record<string, SQLOutputValue>[]，编译器看不到列名，只能在这里说一次。
    // 值仍是 unknown，由下面逐列收窄。
    .all(`${prefix.replace(/[%_]/g, "")}%`) as unknown as SecretDbRow[];
  return rows.map((r) => {
    let data: unknown = null;
    // 只有文本才谈得上解析；不是文本的行当没有数据
    if (typeof r.data === "string") {
      try {
        data = JSON.parse(r.data);
      } catch {
        data = null;
      }
    }
    return {
      id: String(r.id ?? ""),
      kind: String(r.kind ?? ""),
      data,
      updatedAt: Number(r.updated_at ?? 0),
    };
  });
}
