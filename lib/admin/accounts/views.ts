// lib/admin/accounts/views.ts — 读视图：一家一行的账号，加上它名下的凭据。
//
// 账号就是 provider 表的一行（lib/platform/providers.ts），凭据挂在它下面：secrets 表
// 里的 id 已经说明了它是谁的（session:provider:<账号>、key:provider:<账号>:<后缀>）。
// 这里把那些 id 读成一个面板能看的形状：这个账号手上有几条凭据，每条的状态如何。
//
// 敏感的值只写不读：列表里给的是掩码与指纹。

import crypto from "node:crypto";
import { authLog, tokenFingerprint } from "../../account/credential.ts";
import { listProviders, provider, type ProviderRow } from "../../platform/providers.ts";
import { dataDir } from "../../core/paths.ts";
import { credentialsOfKind, kindOf, type CredentialSlot, type SlotReading } from "../../upstream/provider-kinds.ts";
// The kinds register themselves; importing the file is what makes them known.
// 这一条 import 绕成 accounts → kinds → … → platform-state → accounts 的环，
// 所以环上的模块不能在求值期读别人的常量（这里读的都是函数，调用时才取值）。
import "../../kinds/index.ts";
import { CredentialState } from "../../gen/agentfacade/admin/v1/admin_pb.ts";
import { credentialStateText, hasUsableCredential } from "../credentials.ts";

/** 一个账号：provider 表的一行，也就是一份登录身份。 */
export interface AccountView {
  id: string;
  /** 它属于哪个平台：代码里的模板，或者表里的开放平台。 */
  platform: string;
  /** 面板上用来分辨同平台的两个账号。 */
  alias: string;
  /** 凭据的状态。 */
  status: CredentialState;
  credentialCount: number;
  detail: string;
  /** 开关。关着的账号不参与选路。 */
  enabled: boolean;
  /** 权重：大的先试。 */
  weight: number;
  /** 建出来的时刻，Unix 毫秒。 */
  createdAt: number;
}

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

/**
 * 账号那一行的话：说的是**推理凭据**。
 *
 * 以前这里说的是「有可用的 key」—— 门户 cookie 与登录账号也算 key，于是七牛云
 * 只填了门户 cookie 时那一行说「有可用的 key」，与平台行、与路由都矛盾：那个
 * 账号一个请求也发不出去。
 */
function accountDetail(
  account: ProviderRow,
  credentials: CredentialRow[],
  inference: CredentialRow[],
  usable: CredentialRow | undefined,
): string {
  if (usable) {
    // 会话型平台的推理凭据就是登录会话。
    return usable.kind === "session" ? `会话 ${credentialStateText(usable.status)}` : "有可用的推理 Key";
  }
  // 有推理凭据但用不了：说得出是哪一条、什么状态。
  if (inference.length) return `${inference[0].label} ${credentialStateText(inference[0].status)}`;
  // 一点推理凭据都没有：说清是「只配了旁门的凭据」还是「什么都没配」。
  // 只算真的配上的那一条：额度插件的那一段没填时是 missing，拿它说「只有门户
  // cookie」就是拿没配的东西说配了。
  if (credentials.some((c) => c.kind === "cookie" && hasUsableCredential(c.status))) {
    return "没有推理用的凭据（只有额度 Cookie）";
  }
  // 会话型平台的推理凭据就是会话：那时候说的是「还没登录」。
  if (kindOf(account.kind)?.inferWith === "session") return "还没登录";
  return "还没配推理 Key";
}

/**
 * 所有账号：provider 表里的每一行。
 *
 * 以前中转站的账号是「上游:租户号」拼出来的，要在这里展开；现在一个账号就是
 * 一行，所以这里只读表。
 *
 * 逐个账号兜异常：凭据读不出来（secrets 表坏了）是网关自己的故障，不是「这个
 * 账号没有凭据」。一个账号读不出来不能让整页挂掉 —— 面板上那一个账号标成
 * 「读不出来」，别的账号照常列出来。判据与 lib/platform/platform-state.ts 一致
 * （那里把这种账号算 credential_unknown），错的事要落进 auth.log：凭据的毛病
 * 要留痕。
 */
export function listAccounts(): AccountView[] {
  const out: AccountView[] = [];
  for (const row of listProviders()) {
    let credentials: CredentialRow[];
    try {
      credentials = credentialsOf(row.id);
    } catch (e) {
      authLog(dataDir(), `读 ${row.id} 的凭据失败`, (e as Error)?.message ?? String(e ?? ""));
      out.push({
        id: row.id,
        platform: row.platform,
        alias: row.alias,
        // ERROR 是现有的枚举里说「这条凭据坏了」的那一档：读不出来不是「没有
        // 凭据」（那是 MISSING，说的是运维没配好），也不是「过期」。
        status: CredentialState.ERROR,
        // 数不出来：不是「这个账号一条凭据都没有」。
        credentialCount: 0,
        detail: "凭据读不出来：看日志",
        enabled: row.enabled,
        weight: row.weight,
        createdAt: row.createdAt,
      });
      continue;
    }
    // 账号的状态看**推理凭据**：配了门户 cookie 或登录账号不算「有凭据」，
    // 那些东西一个请求也发不出去。开放平台的凭据是 key（不是会话），所以看
    // 推理凭据而不是看会话 —— 那个账号明明有 key 却一直说「没有凭据」。
    const inference = credentials.filter((c) => c.inference);
    const usable = inference.find((c) => hasUsableCredential(c.status));
    const status = usable ? usable.status : inference.length ? inference[0].status : CredentialState.MISSING;
    out.push({
      id: row.id,
      platform: row.platform,
      alias: row.alias,
      status,
      credentialCount: credentials.length,
      detail: accountDetail(row, credentials, inference, usable),
      enabled: row.enabled,
      weight: row.weight,
      createdAt: row.createdAt,
    });
  }
  return out;
}

/** 凭据列表。不给账号就是全部。 */
export function listCredentials(accountId = ""): CredentialRow[] {
  const accounts = accountId ? [accountId] : listAccounts().map((a) => a.id);
  const out: CredentialRow[] = [];
  for (const id of accounts) out.push(...credentialsOf(id));
  return out;
}
