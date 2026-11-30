// lib/intern-ai/auth/errors.ts — 错误分类。
//
// 分类只写一处：SSO 的错误信封（msgCode）与业务接口的（code）都在这里翻成一种
// 错误，调用方靠 kind 决定是重试还是重新登录。
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

/** 出错的时候分什么类，调用方靠它决定是重试还是重新登录。 */
export type InternAiErrorKind =
  | "auth"
  | "captcha"
  | "forbidden"
  | "rate"
  | "request"
  | "upstream"
  | "config";

/** intern-ai 的错误。`message` 是给人看的中文。 */
export class InternAiError extends Error {
  kind: InternAiErrorKind;
  status: number;
  /**
   * 上游说多久之后再来（毫秒）；没说就是 null。
   *
   * 429 会带这个头，而 classify 只看得到状态码与正文。额度用它算「什么时候
   * 恢复」：平台默认的冷却时长与上游说的可能差很远。
   */
  retryAfterMs: number | null = null;

  constructor(kind: InternAiErrorKind, message: string, status = 502) {
    super(message);
    this.name = "InternAiError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * 把状态码和响应体归成一种错误。
 *
 * SSO 的错误信封是 {traceId, msgCode, msg, data, success}，msgCode 是分类：
 *   B0501  人机校验没过
 *   A0101  参数没给对
 *   A0202  身份没通过
 * 业务接口的错误信封是 {code, msg}，code 是数字，0 才是成功。
 */
export function classify(status: number, body: unknown, what: string): InternAiError {
  const record = jsonObjectOf(body);
  const msg = String(record?.msg ?? record?.message ?? record?.error_description ?? record?.error ?? "").slice(0, 200);
  const msgCode = String(record?.msgCode ?? record?.code ?? "");
  const tail = msg ? `：${msg}` : "";

  // 人机校验单独一类：它不是「重试一下就好」，也不是「密码错了」。
  if (msgCode === "B0501" || /human verification/i.test(msg)) {
    return new InternAiError(
      "captcha",
      `${what}：需要人机校验（${msgCode || "B0501"}）${tail}。` +
        `这一步要在浏览器里点一次「确认您不是机器人」，把校验的三个值传进来。`,
      503,
    );
  }
  if (status === 401 || msgCode === "A0202") {
    return new InternAiError("auth", `${what}：会话无效或没带对（${msgCode || `HTTP ${status}`}）${tail}`, 503);
  }
  if (status === 403) {
    return new InternAiError("forbidden", `${what}：没有权限（HTTP 403）${tail}`);
  }
  if (status === 429) {
    return new InternAiError("rate", `${what}：被限流了（HTTP 429），稍后再试`);
  }
  if (status === 400 || status === 422 || msgCode === "A0101") {
    return new InternAiError("request", `${what}：请求被拒（${msgCode || `HTTP ${status}`}）${tail}`);
  }
  if (status === 404) {
    return new InternAiError("request", `${what}：接口不存在（HTTP 404）${tail}`);
  }
  return new InternAiError("upstream", `${what}：上游返回 ${msgCode || `HTTP ${status}`}${tail}`);
}
