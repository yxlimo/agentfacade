// lib/admin/accounts/views.ts — 面板上的账号视图：一家一行的账号，加上它名下的凭据数。
//
// 账号就是 provider 表的一行（lib/platform/providers.ts）。「凭据读出来是什么样」是账号
// 的事实，不是面板的：那一份在 lib/account/credentials.ts（平台状态判定与选路也要问它，
// 而它们不许引管理接口这一层）。这里只剩面板要的那一层：一行一句话（detail）、开关、
// 权重、凭据条数。
//
// 敏感的值只写不读：列表里给的是掩码与指纹。

import { authLog } from "../../account/credential.ts";
import { listProviders, type ProviderRow } from "../../platform/providers.ts";
import { dataDir } from "../../core/paths.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
import { CredentialState } from "../../gen/agentfacade/admin/v1/admin_pb.ts";
import { credentialStateText } from "../credentials.ts";
import { credentialsOf, hasUsableCredential, type CredentialRow } from "../../account/credentials.ts";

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
