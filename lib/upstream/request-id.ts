// lib/upstream/request-id.ts — 归因头的头名，一处定义。
//
// 开放平台的转发（lib/router/upstreams/open-platform.ts）与问上游要模型目录
// （lib/upstream/open-platform-catalog.ts）带的是同一个头：后者在 upstream 这一层，
// 不能为了一个字符串反过来引响应层。
//
// 两个头都不是凭据：request id 每次尝试新生成，账号 id 是内部的数字 id。

/** 每次上游尝试新生成的那个 id 所在的头。 */
export const REQUEST_ID_HEADER = "x-request-id";
/** 这次尝试是谁发起的（内部账号 id）。 */
export const ACCOUNT_ID_HEADER = "x-account-id";
