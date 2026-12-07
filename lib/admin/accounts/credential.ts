// lib/admin/accounts/credential.ts — 试一下 / 刷新一下：凭据自检与手动刷新。
//
// 两家能问的东西不一样：会话型的问账号状态，key 型的问上游的模型清单，额度那一段交给
// 平台的额度插件。这里只按种类分派，不自己判能不能接 —— 那是选路的事。

import { provider, type ProviderRow } from "../../platform/providers.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
// 这一条绕成 accounts → kinds → … → platform-state → accounts 的环，所以环上的
// 模块不能在求值期读别人的常量（这里读的都是函数，调用时才取值）。种类的登记
// 已经由 lib/platform/platforms.ts 引的 kinds 门面触发，这里不再自己引一遍：
// 这个文件要问的是「这个 kind 的模块怎么说」，不是「把 kind 都登记上」。
import { platformModuleOfKind } from "../../upstream/platform-module.ts";
import { openPlatformOf } from "../../platform/open-platforms.ts";
import { fetchOpenPlatformModels } from "../../upstream/open-platform-catalog.ts";
import { quotaPluginOfAccount } from "../../platform/quota-state.ts";
import { clearDeadSession } from "../../account/dead-sessions.ts";
import { openPlatformOfAccount, parseCredentialId } from "../credentials.ts";
import { credentialsOf } from "../../platform/credentials.ts";

/**
 * 一条凭据 id 指向的东西。
 *
 * 面板把凭据的 id 原样交回来，所以这里是唯一的算法：id 先读成「哪个账号、
 * 哪一种」，再按账号的种类决定怎么试。
 */
interface CredentialTarget {
  /** 面板交回来的那条 id：凭据行说它是推理那一段还是额度那一段。 */
  id: string;
  account: ProviderRow;
  /** session / api_key / login。 */
  form: string;
  /** 第几把 key（开放平台一把 key 一个配额）。 */
  tenant: number | null;
  /** 从登录账号里派生出来的那条。 */
  derived: string;
}

/** 试一条凭据还能不能用。 */
export async function testCredential(id: string): Promise<{ ok: boolean; message: string }> {
  const target = targetOf(id);
  if (!target.ok) return { ok: false, message: target.message };
  try {
    return await testTarget(target.value);
  } catch (e) {
    return { ok: false, message: (e as Error)?.message ?? "无法测试这条凭据" };
  }
}

/** 凭据 id → 它指向的账号与形态。 */
function targetOf(id: string): { ok: true; value: CredentialTarget } | { ok: false; message: string } {
  const ref = parseCredentialId(id);
  if (!ref) return { ok: false, message: `无法识别的凭据：${id}` };
  const row = provider(ref.accountId);
  if (!row) return { ok: false, message: `没有这个账号：${ref.accountId}` };
  return {
    ok: true,
    value: {
      id,
      account: row,
      // 派生出来的那一条是从那一段凭据里取的：它算一条 key，不算账号。
      form: ref.derived ? "api_key" : ref.form,
      tenant: ref.tenant,
      derived: ref.derived,
    },
  };
}

/**
 * 按账号的种类试一条凭据。
 *
 * 各家能问的东西不一样：有的问账号状态，有的问额度，有的问钱包。
 */
async function testTarget(target: CredentialTarget): Promise<{ ok: boolean; message: string }> {
  const p = target.account;
  // 怎么试是那一家自己的事（lib/<vendor>/credential.ts）。没有说了的，就是
  // 「一把推理 key 加额度那几段」那种形状：七牛云、讯飞星火与通用开放平台
  // （openai / anthropic）的凭据长得一样，走同一个测试。
  const handlers = platformModuleOfKind(p.kind)?.credential;
  if (handlers) return handlers.test(p);
  if (openPlatformOfAccount(p.id)) return testKeyOrQuotaCredential(p, target.id);
  return { ok: false, message: `这个账号不支持测试凭据：${p.id}` };
}

/**
 * 一把推理 key 加额度那几段的平台怎么试。
 *
 * 两段的试法不一样：推理 key 拿去问上游要模型清单（那是同一份鉴权，上游收下
 * 这个 key 才答得出清单），额度那一段交给平台的额度插件问一次 —— 门户 cookie
 * 只有那个接口认。不按 id 的后缀猜是那一段：两段共用一个存储位置的平台（七牛
 * 云）后缀分不出来，凭据行上的 inference 才是唯一判据。
 */
async function testKeyOrQuotaCredential(
  account: ProviderRow,
  id: string,
): Promise<{ ok: boolean; message: string }> {
  const row = credentialsOf(account.id).find((c) => c.id === id);
  if (!row) return { ok: false, message: `没有这条凭据：${id}` };
  if (row.inference) return testInferenceKey(account);
  return testQuotaCredential(account);
}

/** 推理那段：问一次上游的模型清单。 */
async function testInferenceKey(account: ProviderRow): Promise<{ ok: boolean; message: string }> {
  const key = String(kindOf(account.kind)?.keyOf?.(account, account.id) ?? "").trim();
  if (!key) return { ok: false, message: "未配置推理 Key" };
  const platform = openPlatformOf(account.platform);
  if (!platform || !String(platform.baseUrl ?? "").trim()) {
    // 没地址可问（平台行没填）：key 在不在就是能确认的全部。
    return { ok: true, message: "推理 Key 已配置（这个平台没有地址，问不到上游）" };
  }
  const models = await fetchOpenPlatformModels(platform, key);
  return models
    ? { ok: true, message: `可用，上游答了 ${models.length} 个模型` }
    : {
        ok: false,
        message: "上游没有答模型清单：key 可能不对，也可能是这个平台没有 /models（细节看日志）",
      };
}

/** 额度那段：交给平台行的地址认出的额度插件问一次（插件不 reject，答不出来就是 unknown）。 */
async function testQuotaCredential(account: ProviderRow): Promise<{ ok: boolean; message: string }> {
  const plugin = quotaPluginOfAccount(account);
  if (!plugin) return { ok: false, message: "这个平台没有额度插件，这段凭据没有可以问的接口" };
  const probe = await plugin.probe(account);
  if (probe.state === "ok") return { ok: true, message: probe.message ? `可用，${probe.message}` : "可用" };
  return { ok: false, message: probe.message || `额度接口没答上来（${probe.state}）` };
}

/** 强制刷新一条凭据。 */
export async function refreshCredential(
  id: string,
): Promise<{ ok: boolean; message: string; generation: number }> {
  const target = targetOf(id);
  if (!target.ok) return { ok: false, message: target.message, generation: 0 };
  try {
    return await refreshTarget(target.value, id);
  } catch (e) {
    const err = e as { message?: string; hint?: string };
    return {
      ok: false,
      message: err?.hint ? `${err.message}：${err.hint}` : err?.message ?? "无法刷新这条凭据",
      generation: 0,
    };
  }
}

/** 按账号的种类刷新一条凭据。 */
async function refreshTarget(
  target: CredentialTarget,
  id: string,
): Promise<{ ok: boolean; message: string; generation: number }> {
  const p = target.account;
  // 操作者主动点了「刷新一下」：就算平台刚才拒过，也再试一次。
  clearDeadSession(`session:provider:${p.id}`);
  // 刷新也是那一家自己的事（lib/<vendor>/credential.ts）：会话型的只能读现在
  // 这一份（换令牌是定时器的事），没有刷新通道的直说过期要重登。
  const handlers = platformModuleOfKind(p.kind)?.credential;
  if (handlers) return handlers.refresh(p, id);
  return { ok: false, message: `这条凭据不支持刷新：${id}`, generation: 0 };
}
