// lib/admin/accounts.ts — 账号与凭据：一家一行的账号，加上它名下的凭据。
//
// 「凭据读出来是什么样」（credentialsOf / inferenceCredentialsOf / canInfer）是账号的
// 事实，住在 lib/account/credentials.ts：平台状态判定与选路也要问它，而它们不许引管理
// 接口这一层。这里只剩面板要的那一层（账号视图、凭据列表），以及增删与登出。
//
// 实现按职责拆在 accounts/ 下：读视图（views）、增删与登出（manage）、凭据自检与
// 刷新（credential）。对外仍然只有这一道门：调用方只认下面的名字，不认内部布局。
export {
  canInfer,
  credentialsOf,
  inferenceCredentialOf,
  inferenceCredentialsOf,
} from "../account/credentials.ts";
export { listAccounts, listCredentials } from "./accounts/views.ts";
export { deleteAccount, logoutAccount } from "./accounts/manage.ts";
export { refreshCredential, testCredential } from "./accounts/credential.ts";
export type { AccountView } from "./accounts/views.ts";
export type { CredentialRow } from "../account/credentials.ts";
