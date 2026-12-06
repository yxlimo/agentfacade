// lib/core/credential-ids.ts — 凭据在数据库里的 id。
//
// 每个 provider 的凭据都归它自己 —— 两个同 kind 的账号各有各的会话。
// 这一处是唯一的算法：会话是 session:provider:<id>，多出来的东西
// （一把 key、一个租户）往后接一段。
//
// 为什么在 core 而不是 account：它就是一个字符串函数，不认识账号也不认识库
// （存储层的迁移也要用它拼 id，而 store 不该反过来认识 account 这一层）。
// 谁都可以引它，所以它只能住在谁都不占的共用层。

export function providerSecretId(providerId: string, suffix = ""): string {
  return suffix ? `key:provider:${providerId}:${suffix}` : `session:provider:${providerId}`;
}
