// lib/core/auth-error.ts — 一次不能继续的失败，带着客户端该看到的状态。
//
// 为什么在 core：抛出它的地方分布在整个立面之后 —— 方言层的流
// （lib/dialect/stream.ts）、健康页与凭据探测（lib/upstream/）、厂商 transport、
// 响应层。谁的下面都不是，所以只能住在共用层：这几处为了一行 import 去认账号层，
// 就等于把「账号」变成它们共同的下限。
//
// 与 lib/core/result.ts 的分工：那边是「一次写入的结果」的回执（返回给调用方看），
// 这边是「这条请求走不下去了」的抛出物（带 http 状态、给客户端的中文提示、以及
// 上游自己的状态码）。两者都是错误信封，但不是同一个东西。

/** Thrown when a credential cannot be used. `status` is the HTTP code. */
export class AuthError extends Error {
  status: number;
  hint: string;
  /** The error type the agent sees, when it is not the usual one for the status. */
  type?: string;

  constructor(message: string, hint: string, status = 503, type?: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.hint = hint;
    this.type = type;
  }
}
