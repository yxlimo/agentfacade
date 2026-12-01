// lib/router/openai-platform.ts — the inference call of an open platform.
//
// The open platforms (SenseNova, 书生·端砚) all answer in the OpenAI dialect:
// the request goes out as it is, the answer comes back as it is, and the
// account's inference key is what authenticates it. The cookie is the login
// state; the key is what the inference endpoint wants.
//
// What differs between the platforms is the base URL, the name they are called
// in the errors, and where the key comes from — so those are what the caller
// passes in.

import { AuthError } from "../account/credential.ts";

/** 一个开放平台的推理端点。 */
interface OpenAiPlatform {
  /** 平台在错误里的名字：sensenova、intern-ai。 */
  id: string;
  /** 平台在人看的提示里的名字：SenseNova、书生·端砚。 */
  label: string;
  /** 推理端点的地址（`/chat/completions` 接在后面）。 */
  base: string;
  /** 账号上的推理 key。没有就是空的。 */
  key: string;
}

/**
 * 发一个请求到开放平台的推理端点。
 *
 * 请求体是 OpenAI 形状的，原样发过去；答案也是 OpenAI 形状的，原样回来。
 * 上游报错了就把它的原话带回去 —— 平台自己的话比「上游失败了」有用。
 *
 * `signal` 是「客户端走了」那个信号：给了就交给 fetch，客户端走了就把这条
 * 上游请求停掉（上游还在算就是在计费）。
 */
export async function openAiPlatformChat(
  platform: OpenAiPlatform,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Response> {
  if (!platform.key) {
    throw new AuthError(
      `${platform.id} has no inference key`,
      `${platform.label} 账号上没有推理用的 API key。请在面板上填一把。`,
      500,
    );
  }
  // Headers.set 不分大小写：调用方自己送来一个 `authorization` 也只会被这一句
  // 覆盖，不会多出一条 —— 对象字面量会留下两条（大小写不同算两个键），到上游
  // 合成一个逗号串，两把凭据一起发出去。
  const headers = new Headers({ ...extraHeaders });
  headers.set("content-type", "application/json");
  headers.set("authorization", `Bearer ${platform.key}`);
  headers.set("accept", body.stream ? "text/event-stream" : "application/json");
  // pi-lens-ignore: ssrf -- the host is the platform's configured base URL (an operator setting, same trust level as the account), so an allowlist here would only restate that config
  const response = await fetch(`${platform.base}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok && response.status === 401) {
    throw new AuthError(
      `${platform.id} rejected the key`,
      `${platform.label} 拒绝了推理用的 API key（HTTP 401）。在面板上换一把。`,
      502,
    );
  }
  return response;
}
