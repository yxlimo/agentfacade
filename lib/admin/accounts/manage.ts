// lib/admin/accounts/manage.ts — 增删与登出：账号行与它名下的凭据一起动。
//
// 删干净是这里的全部要求：账号的 id 会被复用，留下一条旧记录就等于把它送给下一个
// 顶着这个 id 的账号（凭据、冷却、「正在登录」都算）。

import { log } from "../../core/log.ts";
import { deleteProviderCredentials, deleteProviderRow, provider } from "../../platform/providers.ts";
import { clearOpenPlatformKey } from "../../upstream/open-platform-credentials.ts";
import { forgetAccountSnapshot } from "../upstreams.ts";
import { clearCooldown } from "../../route/cooldown.ts";
import { forgetLogins } from "../login.ts";

/**
 * 注销：把一个账号的凭据删掉。
 *
 * 账号的 id 就是 provider 表那一行的 id。凭据跟着账号走：会话、key，中转站旧
 * 库里按序号存的那一份也一起删 —— 不删它，下一次读又搬回来。
 */
export function logoutAccount(accountId: string): { ok: boolean; message: string; removed: number } {
  const id = String(accountId ?? "").trim();
  if (!id) return { ok: false, message: "需要提供账号 id", removed: 0 };
  const row = provider(id);
  if (!row) return { ok: false, message: `没有这个账号：${id}`, removed: 0 };
  const removed = forgetAccountRecords(id);
  if (!removed) return { ok: true, message: "这个账号没有凭据", removed: 0 };
  log.info(`[ADMIN] ${id} 注销了，删掉 ${removed} 条凭据`);
  return { ok: true, message: `已注销，删除 ${removed} 条凭据`, removed };
}

/**
 * 一个账号的凭据，删干净。
 *
 * 两处都要删：账号自己名下那些、健康快照里它的那段。少删一处，那个账号就会
 * 带着旧身份回来 —— 快照里的额度会继续显示着一个已经不存在的账号。
 */
export function forgetAccountRecords(accountId: string): number {
  // 登录会话先停再删：账号 id 会被复用，留一条 pending 会话就等于把
  // 「正在登录」送给下一个顶着这个 id 的账号（面板该说「没有可用凭据」）。
  forgetLogins(accountId);
  let removed = deleteProviderCredentials(accountId);
  // 开放平台的凭据自己清一遍：那把 key 是这个账号的全部身份，删账号就得删它
  // —— 不然它就成了一条没人认领的孤儿记录（存凭据的地方换了位置也不怕）。
  clearOpenPlatformKey(accountId);
  forgetAccountSnapshot(accountId);
  // 冷却也一起删：账号 id 会被复用（下一个账号接着排队），留着这一行，新账号
  // 开局就在冷却里 —— 面板说它可用，网关说它冷却中。
  try {
    clearCooldown(accountId);
  } catch (e) {
    log.warn(`[ADMIN] ${accountId} 的冷却删不掉：${(e as Error)?.message}`);
  }
  return removed;
}

/**
 * 删一个账号：行与凭据一起。
 *
 * 凭据由 forgetAccountRecords 删干净 —— 那里知道每个平台的凭据放在哪。
 */
export function deleteAccount(accountId: string): { ok: boolean; message: string; removed: number } {
  const id = String(accountId ?? "").trim();
  if (!id) return { ok: false, message: "需要提供账号 id", removed: 0 };
  const row = provider(id);
  if (!row) return { ok: false, message: `没有这个账号：${id}`, removed: 0 };
  const removed = forgetAccountRecords(id);
  deleteProviderRow(id);
  log.info(`[ADMIN] ${id} 删了，连 ${removed} 条凭据一起`);
  return { ok: true, message: removed > 0 ? `已删除该账号及其 ${removed} 条凭据` : "已删除", removed };
}
