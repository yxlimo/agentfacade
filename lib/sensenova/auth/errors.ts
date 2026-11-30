// lib/sensenova/auth/errors.ts — 错误分类。
//
// 分类只写一处：上游的两种错误信封（控制台的 details 与推理端的 error）都在这里
// 翻成一种错误，调用方靠 kind 决定是重试还是重新登录。
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

/** 出错的时候分什么类，调用方靠它决定是重试还是重新登录。 */
export type SenseNovaErrorKind = "auth" | "forbidden" | "rate" | "request" | "upstream" | "config";

/** SenseNova 的错误。`message` 是给人看的中文。 */
export class SenseNovaError extends Error {
  kind: SenseNovaErrorKind;
  status: number;
  /**
   * 上游说多久之后再来（毫秒）；没说就是 null。
   *
   * 只有 429 会带这个头。额度要把它换算成「什么时候恢复」—— 缺了它，限流就只能
   * 按平台的默认时长等，而上游说的可能长得多的多。
   */
  retryAfterMs: number | null = null;

  constructor(kind: SenseNovaErrorKind, message: string, status = 502) {
    super(message);
    this.name = "SenseNovaError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * 把状态码和响应体归成一种错误。
 *
 * 平台的错误信封有两种：控制台那边是
 * {"code":16,"details":[{"reason":…,"message":…}]}，推理端点是
 * {"error":{"code":16,"message":…}}。两种都要读得出人话。
 */
export function classify(status: number, body: unknown, what: string): SenseNovaError {
  const record = jsonObjectOf(body);
  const details = record?.details;
  const items = Array.isArray(details) ? details : [];
  const reason = String(jsonObjectOf(items.find((d) => Boolean(jsonObjectOf(d)?.reason)))?.reason ?? "");
  const localized = String(jsonObjectOf(items.find((d) => Boolean(jsonObjectOf(d)?.message)))?.message ?? "");
  const message = String(record?.message ?? record?.error_description ?? record?.error ?? localized ?? "").slice(0, 200);
  const tail = reason ? `（${reason}）` : message ? `：${message}` : "";
  if (status === 401) {
    return new SenseNovaError("auth", `${what}：会话已过期或没带对（HTTP 401）${tail}`, 503);
  }
  if (status === 403) {
    return new SenseNovaError("forbidden", `${what}：没有权限（HTTP 403）${tail}`);
  }
  if (status === 429) {
    return new SenseNovaError("rate", `${what}：被限流了（HTTP 429），稍后再试`);
  }
  if (status === 400 || status === 422) {
    return new SenseNovaError("request", `${what}：请求被拒（HTTP ${status}）${tail}`);
  }
  if (status === 404) {
    return new SenseNovaError("request", `${what}：接口不存在（HTTP 404）`);
  }
  return new SenseNovaError("upstream", `${what}：上游返回 HTTP ${status}${tail}`);
}
