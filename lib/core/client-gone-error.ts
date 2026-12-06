// lib/core/client-gone-error.ts — 客户端走了。
//
// 为什么在 core：抛出它的地方不止响应层 —— 厂商 transport（WorkBuddy 的那条）在
// signal 被中止时也抛它，而那一层不该为了一个类去认响应层。与 AuthError 同一个
// 理由：抛出物分布在整个立面之后，谁的下面都不是，只能住共用层。
//
// 它的意思不是「上游错了」：账号没有问题，答复只是没人要。所以它不带上游状态、
// 不带业务码，分类器会把它算成「不可降级」，账号不会被记冷却。

/** 客户端在答复发完之前走了：连接断了，或者它不读了。 */
export class ClientGoneError extends Error {
  constructor() {
    super("the client went away before the answer was finished");
    this.name = "ClientGoneError";
  }
}
