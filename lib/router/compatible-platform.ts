// lib/router/compatible-platform.ts — 开放平台的转发适配器。
//
// 声明（地址、key 从哪来、额度怎么问）住在 lib/kinds/compatible-platform.ts，这里
// 只说请求怎么发出去：声明 + 路由的请求上下文 → 一个 deliver。一个方言一个，
// 因为两边的转发函数不同（OpenAI 原样透传，Anthropic 要转报文）。
//
// 为什么不写在声明旁边：转发要引 router（策略、答复层、请求上下文），而平台
// 模块文件不引 router。组合根（lib/runtime/platform-modules.ts）把这两个造出来的
// 函数挂到各家模块的 deliver 上 —— 与四家模拟客户端同一个写法。

import { provider as providerRow, type ProviderRow } from "../platform/providers.ts";
import type { CompatiblePlatform } from "../kinds/compatible-platform.ts";
import type { PlatformDeliver } from "../upstream/platform-module.ts";
import { openAiPlatformChat } from "./openai-platform.ts";
import { anthropicPlatformChat, toAnthropicPlatform, toOpenAiPlatform } from "./upstreams/index.ts";

/** 开放平台（OpenAI 方言）的转发：请求原样过去，答案原样回来。 */
export function openAiPlatformDeliver(platform: CompatiblePlatform): PlatformDeliver {
  return (ctx, body, route, dialect, stream, out) =>
    toOpenAiPlatform(ctx, body, route, dialect, stream, out, {
      log: platform.kind,
      what: platform.what ?? platform.label,
      chat: (openaiBody, headers, accountId, signal) => {
        const row = rowOf(accountId, platform.kind, route.platform);
        return openAiPlatformChat(
          {
            id: platform.kind,
            label: platform.what ?? platform.label,
            base: platform.baseUrl(row),
            key: platform.keyOf(row, accountId),
          },
          openaiBody,
          headers,
          signal,
        );
      },
    });
}

/** 开放平台（Anthropic 方言）的转发：报文在这里转，冷却与降级走同一套策略。 */
export function anthropicPlatformDeliver(platform: CompatiblePlatform): PlatformDeliver {
  return (ctx, body, route, dialect, stream, out) =>
    toAnthropicPlatform(ctx, body, route, dialect, stream, out, {
      log: platform.kind,
      what: platform.what ?? platform.label,
      chat: (anthropicBody, headers, accountId, signal) => {
        const row = rowOf(accountId, platform.kind, route.platform);
        return anthropicPlatformChat(
          {
            id: platform.kind,
            label: platform.what ?? platform.label,
            base: platform.baseUrl(row),
            key: platform.keyOf(row, accountId),
          },
          anthropicBody,
          headers,
          signal,
        );
      },
    });
}

/**
 * 策略选中了哪个账号，就是那一行。
 *
 * 行可能已经不在了（请求在路上时账号被删），那就只拿 id 拼一个：地址与 key
 * 都是从账号上取的，取不到 key 会报「账号上没有推理用的 API key」，比在这里
 * 抛一个空指针清楚。
 */
function rowOf(accountId: string, kind: string, platform: string): ProviderRow {
  const known = providerRow(accountId);
  if (known) return known;
  return {
    id: accountId,
    platform,
    kind,
    region: "",
    alias: "",
    enabled: true,
    weight: 0,
    policy: "single",
    createdAt: 0,
    updatedAt: 0,
  };
}
