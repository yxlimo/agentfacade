// lib/platform/platform-state.ts — 这个平台现在能不能接请求。
//
// 「能不能接」是一件事，四个地方都要知道：路由选谁、目录公布什么、平台页说
// 什么、健康检查报什么。以前它们各自判一遍，判据只有「有没有开着的账号」——
// 账号建了但没填 key、没登录的平台照样公布模型、照样进候选，最后在转发里
// 才报「账号上没有推理用的 API key」。那时候已经答不出去了：答复写给客户端
// 就收不回来。
//
// 所以判定收在这里，四处都用它。判定的顺序就是状态的顺序，先命中先返回：
//
//   no_account         平台名下没有账号
//   accounts_off       有账号，但一个都没开
//   no_credential      有开着的账号，但一个能推理的凭据都没有
//   credential_expired 有开着的账号，推理凭据在，但它过期了（或被拒了）
//   credential_unknown 有开着的账号，但凭据一个都读不出来
//   out_of_credits     凭据有了，额度用尽了
//   cooling            凭据有了，没有能接的账号（有账号在冷却里）
//   queued             账号与凭据都好，但最近每次请求都被上游排进队列
//   ready              至少有一个账号现在就能接
//
// 「有账号且都关着」与「有账号开着但都没凭据」是两件事：前者是开关的问题，
// 后者是面板上要填 key 或者登录。报成同一句话，人就不知道该改哪一处。
//
// 会话型平台（MiniMax、Qoder、WorkBuddy、ZCode）压根没有「API Key」这一说：
// 它们的推理凭据就是登录会话。会话过期只说明「定时器还没刷好」，说成「没有
// 凭据」会把人引到填 key 上 —— 所以过期单独一档（credential_expired）。
// 凭据读不出来（网关自己的故障）也单独一档：那是「不知道凭据怎么样」，不是
// 「运维没配好」。混进 no_credential 会把平台的账说成运维的错。
//
// 额度用尽与冷却不摘模型：目录恒为平台全量。说的是「这个平台现在接不了这个
// 请求」，不是「这个平台没有这个模型」—— 后者会让客户端去改模型名，而真正
// 该做的是等一会儿再试。
//
// 排队（queued）也是这个意思，只是它比前两档更「只关于展示」：
//
//   · 它不冷却账号。上游排队不是账号的错，而且冷却会把那个账号的**别的**模型
//     一起带走 —— 那些模型从来没排过队。
//   · 它不改选号。判据来自最近几次请求的结果（lib/core/upstream-failures.ts），那是
//     事后的事实；拿它去挑账号等于用上一次的排队去赌这一次。
//
// 所以这一档只回答面板上那一格：这个平台上一次、上几次都排不上去，绿的那个
// 「就绪」是在骗人。
//
// 它住在平台层，因为答案是「这个平台怎么样」，而问的人横跨三层：路由选号、
// 目录公布、面板与健康检查都要同一个答案，谁都不能自己再判一遍。放在 admin
// 层的时候路由要反过来引管理接口 —— 那正是这一战役要拆掉的依赖方向。
// 套餐窗口那一问随之在 lib/platform/plan-window.ts，两边问的是同一件事，答案也
// 必须是同一个。
//
// 实现按职责拆在同目录的 platform-state/ 下：
//
//   availability.ts 平台可用性：一次算齐几个平台，或者只算一个
//   judgment.ts    判定一个平台：凭据、额度、冷却、排队
//   state.ts       状态词、已声明的模型、账号的恢复时刻
//
// 三份之间只往一个方向依赖：availability → judgment → state。
//
// 对外的名字还是下面这几个，调用点不用改。
//
// 凭据那一段（`inferenceCredentialsOf`、`hasUsableCredential`）住在
// lib/platform/credentials.ts：那是账号的事实，不是管理接口的（读取件原来在
// lib/admin/accounts/views.ts，2026-05 的分层战役里整段下沉，这里不再有那条
// platform → admin 的值依赖）。

export type { PlatformAvailability } from "./platform-state/availability.ts";
export { platformAvailabilities, platformAvailability } from "./platform-state/availability.ts";
export type { PlatformState } from "./platform-state/state.ts";
export { accountRecoveryAtMs, declaredModels } from "./platform-state/state.ts";
