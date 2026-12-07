// lib/core/credential-ids.ts — 凭据在 secrets 表里的行 id。
//
// 每个 provider 的凭据都归它自己 —— 两个同 kind 的账号各有各的会话。
// 这一处是唯一的算法：会话是 session:provider:<id>，多出来的东西
// （一把 key、一个租户）往后接一段。
//
// 它是一段**行键的写法**，不是一个凭据对象：读它的人横跨每一层（各家账号件、
// lib/kinds、lib/upstream、lib/account、lib/platform），写它的那条路在存储层
// （lib/store/migrate-platforms.ts 的旧 kind 搬迁要按这个 id 找到旧行）。
//
// 为什么留在这里，而不是跟着「凭据」进 lib/account：那样存储层就要反过来引
// account 才能拼一个行键 —— 迁移读的是库，不该认账号这一层。行键的写法必须
// 在存储层**脚下**：lib/store 只许引 lib/core 与 lib/dialect，所以它落在 core，
// 和 lib/core/ids.ts 那些「谁都可能拼一遍、拼错就找不到行」的纯写法在一起。
//
// 判定过「搬到 lib/store」：那是它主题上的家（secrets 表的键），但这一处搬不动 ——
// 存储层的迁移与本文件同层，搬过去只是把同一段字符串挪个目录，还让 core 多欠一条边。
// 已记在交付报告里，等 store 的写域开放再判。

export function providerSecretId(providerId: string, suffix = ""): string {
  return suffix ? `key:provider:${providerId}:${suffix}` : `session:provider:${providerId}`;
}
