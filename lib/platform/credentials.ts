// lib/platform/credentials.ts — 一个账号名下的凭据，读出来是什么样。
//
// Why here: platform-state judgment (lib/platform/platform-state/judgment.ts) has
// to ask "does this account have a usable inference credential", and so does the
// router. The readers used to live in lib/admin/accounts/views.ts (which is why
// the response layer had an edge into the panel layer), then in lib/account/,
// which made the platform layer import the account layer — the account layer is
// the one that reads provider rows, so the edge ran upward. The reader only ever
// needs a provider row and a kind's slot declarations, both of which live here
// and in lib/upstream: it is a platform fact, not account behaviour. The panel
// view (AccountView / listAccounts / listCredentials) stays in lib/admin.
//
// 凭据挂在账号下面：secrets 表里的 id 已经说明了它是谁的（session:provider:<账号>、
// key:provider:<账号>:<后缀>）。这里把那些 id 读成面板与判定都能用的形状：这个账号
// 手上有几条凭据，每条的状态如何。敏感的值只写不读：给出的是掩码与指纹。

import crypto from "node:crypto";
import { tokenFingerprint } from "../account/token-fingerprint.ts";
// 名字 → 能力的那张表在 lib/upstream/kind-registry.ts：那张表是上游种类的契约。
import { credentialsOfKind, kindOf } from "../upstream/kind-registry.ts";
// 声明的形状（CredentialPlan 里那几段）是契约本身，仍从契约文件取。
import type { CredentialSlot, SlotReading } from "../upstream/provider-kinds.ts";
// The kinds register themselves; importing the file is what makes them known.
// 这一条 import 绕成 credentials → kinds → … → platform-state → credentials 的环，
// 所以环上的模块不能在求值期读别人的常量（这里读的都是函数，调用时才取值）。
import "../kinds/index.ts";
import { CredentialState } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { provider, type ProviderRow } from "./providers.ts";

/** 一条凭据。 */
export interface CredentialRow {
  id: string;
  accountId: string;
  /** 账号属于哪个平台。凭据挂在账号上，平台是它所在的那一层。 */
  platform: string;
  /** session / api_key / cookie。 */
  kind: string;
  /**
   * 这条凭据能不能拿去推理。
   *
   * 有些平台配了两份：会话（问额度用）与 key（推理用）。只有推理的那一份
   * 是 true —— 别的配了也不算数，所以「这个账号能不能推理」按它判。
   */
  inference: boolean;
  label: string;
  /** 掩码后的值：只留前几位。 */
  masked: string;
  /** 值的指纹，用来认出「还是那一条」。 */
  fingerprint: string;
  /** 这条凭据的状态。 */
  status: CredentialState;
  generation: number;
  expiresAt: number;
  lastOkAt: number;
  lastError: string;
  updatedAt: number;
}

/**
 * 这一条凭据能不能拿去推理。
 *
 * 判据只有一处：注册表说这一类上游的推理凭据是哪一份（inferWith），凭据的
 * 形态（session / api_key）说它自己是不是那一份。login 与 cookie 永远不是
 * —— 它们只是账号本身与查额度用的旁门。
 *
 * kind 没登记时一律 false：没有登记就没有这一类上游的规矩，猜不得（开放平台
 * 的 kind 登记了，所以它的账号有推理凭据：那一把 API key）。
 */
export function canInfer(kindName: string, form: string): boolean {
  const kind = kindOf(kindName);
  if (!kind) return false;
  if (form !== "session" && form !== "api_key") return false;
  return kind.inferWith === form;
}

/** 这个状态算「有能用的凭据」吗。 */
export function hasUsableCredential(state: CredentialState): boolean {
  return (
    state === CredentialState.AUTHENTICATED ||
    state === CredentialState.ANONYMOUS ||
    state === CredentialState.USABLE
  );
}

/** 指纹：同一个值永远是同一个指纹，换一个值就是另一个。 */
function fingerprintOf(value: string): string {
  if (!value) return "";
  return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

/** 掩码：只留前几位。 */
function maskOf(value: string): string {
  return value ? tokenFingerprint(value) : "";
}

/** 一条凭据读出来是什么状态：会话过没过期、平台拒过没有。 */
function statusOf(reading: SlotReading): CredentialState {
  if (!reading.present) return CredentialState.MISSING;
  // 平台拒过这份会话：它已经作废了，重新授权才有新的。
  if (reading.session?.refused) return CredentialState.EXPIRED;
  const expiresAt = reading.session?.expiresAt ?? 0;
  if (expiresAt > 0 && expiresAt <= Date.now()) return CredentialState.EXPIRED;
  return CredentialState.USABLE;
}

/** 声明里的一段读成面板上的一行。 */
function rowOf(account: ProviderRow, slot: CredentialSlot, reading: SlotReading): CredentialRow {
  return {
    id: reading.id,
    accountId: account.id,
    platform: account.platform,
    kind: slot.form,
    inference: canInfer(account.kind, slot.form),
    label: slot.label,
    masked: maskOf(reading.value),
    fingerprint: fingerprintOf(reading.value),
    status: statusOf(reading),
    generation: reading.session?.generation ?? 0,
    expiresAt: reading.session?.expiresAt ?? 0,
    lastOkAt: reading.session?.lastOkAt ?? 0,
    lastError: reading.session?.refused ? "这份会话已经失效，需要重新授权" : "",
    updatedAt: reading.updatedAt,
  };
}

/**
 * 一个账号的凭据。
 *
 * 形状由种类的声明说（lib/upstream/provider-kinds.ts 的 CredentialPlan）：这一段是会话、
 * 是推理 key、还是额度 cookie，叫什么名字，从哪儿读。这里只管遍历，不判哪一类
 * 是哪一类 —— 那种 switch 与面板、与写入那一头各写一份，三份迟早不一致（同一个
 * 平台可以有三四种叫法，就是这么来的）。
 *
 * 没配的那一段不列：面板上不能出现「有凭据」却没有凭据的行。例外是声明里写了
 * alwaysList 的那几段（面板要看得见「这段还没填」）。
 *
 * 账号的 id 就是 provider 表那一行的 id：先按 id 取行，行说它是哪个平台的。
 */
export function credentialsOf(accountId: string): CredentialRow[] {
  const out: CredentialRow[] = [];
  const account = provider(accountId);
  if (!account) return out;
  for (const slot of credentialsOfKind(account.kind).slots(account)) {
    const reading = slot.read(account);
    if (!reading.present && !slot.alwaysList) continue;
    out.push(rowOf(account, slot, reading));
  }
  return out;
}

/**
 * 这个账号的**全部**推理凭据。
 *
 * 与 inferenceCredentialOf 的区别：那个只给「现在能用」的那一条，这个给所有
 * 推理凭据 —— 判定要分得出「有凭据但过期了」与「压根没有凭据」：前者等人
 * 刷新或重新登录，后者要人去面板上填。
 */
export function inferenceCredentialsOf(accountId: string): CredentialRow[] {
  return credentialsOf(accountId).filter((row) => row.inference);
}

/**
 * 这个账号拿去推理的那一条凭据。
 *
 * 有些平台配了两份凭据：会话（问额度用）与 key（推理用）。只有推理的那一份
 * 算数 —— 别的配了也不算数，所以这里按 `inference` 挑，不按「有没有凭据」挑。
 *
 * 找不到就是 null：面板上要说「没有推理凭据」，路由也不该把它算成能接。
 */
export function inferenceCredentialOf(accountId: string): CredentialRow | null {
  for (const row of inferenceCredentialsOf(accountId)) {
    if (!hasUsableCredential(row.status)) continue;
    return row;
  }
  return null;
}
