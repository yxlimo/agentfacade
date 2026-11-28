// lib/admin/accounts.ts — 账号与凭据：一家一行的账号，加上它名下的凭据。
//
// 账号就是 provider 表的一行（lib/providers.ts），凭据挂在它下面：secrets 表
// 里的 id 已经说明了它是谁的（session:provider:<账号>、key:provider:<账号>:<后缀>）。
// 这里把那些 id 读成一个面板能看的形状：这个账号手上有几条凭据，每条的状态如何。
//
// 敏感的值只写不读：列表里给的是掩码与指纹。
//
// 实现按职责拆在 accounts/ 下：读视图（views）、增删与登出（manage）、凭据自检与
// 刷新（credential）。对外仍然只有这一道门：调用方只认下面的名字，不认内部布局。
export {
  canInfer,
  credentialsOf,
  inferenceCredentialOf,
  inferenceCredentialsOf,
  listAccounts,
  listCredentials,
} from "./accounts/views.ts";
export { deleteAccount, forgetAccountRecords, logoutAccount } from "./accounts/manage.ts";
export { refreshCredential, testCredential } from "./accounts/credential.ts";
export type { AccountView, CredentialRow } from "./accounts/views.ts";
