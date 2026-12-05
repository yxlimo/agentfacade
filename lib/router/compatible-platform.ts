// lib/router/compatible-platform.ts — 声明式登记一个开放平台。
//
// 开放平台只有三件事各不相同：地址、key 从哪来、额度怎么问。方言翻译在
// lib/dialect/，转发在 lib/router/openai-platform.ts —— 那些是所有开放平台
// 共用的，不该每接一个平台重写一遍。
//
// 所以接一个平台的成本应该是一段声明，而不是五个文件。

import { provider as providerRow, type ProviderRow } from "../platform/providers.ts";
import {
  fromUpstreamStatus,
  registerKind,
  type CredentialPlan,
  type CredentialView,
  type HealthSnapshot,
  type ProviderKind,
  type QuotaView,
} from "../upstream/provider-kinds.ts";
import type { CatalogModel } from "../catalog/catalog-models.ts";
import { openAiPlatformChat } from "./openai-platform.ts";
import { toOpenAiPlatform } from "./upstreams/index.ts";

/** 一个「OpenAI 方言、key 鉴权、原样透传」的平台。 */
export interface CompatiblePlatform {
  /** provider 表里的 kind。 */
  kind: string;
  /** 面板上显示的名字。 */
  label: string;
  /**
   * 上游报错时在提示里怎么称呼它。默认就是 `label`。
   *
   * 留这一项是因为提示里的名字与面板上的名字可以不一样（原来是「SenseNova 」
   * 带一个空格），改掉会让日志里那句话变样。
   */
  what?: string;
  /** 登录办法。key 类平台通常是 "api_key"。 */
  login: ProviderKind["login"];
  /**
   * 这一类上游发推理请求时拿哪一份凭据。
   *
   * 开放平台都是 key 鉴权，所以这一项基本是 "api_key"；写在这里是为了让
   * 每一类都明说自己的推理凭据是哪一份，不靠默认值猜。
   */
  inferWith: ProviderKind["inferWith"];
  /** 要不要区域。 */
  needsRegion?: boolean;
  /**
   * 这一类平台默认的推理地址（不给就是没有）。
   *
   * 跟其它能力格一起登记进注册表：额度请求靠它分辨「行上的地址还是默认那台」
   * （lib/core/quota-plugin-registry.ts 的 quotaEndpointBase）。行上的地址还等于它时，额度问
   * 插件自己那台（门户、控制台、钱包）；用户把行指到别处时，跟着行走。
   */
  defaultBaseUrl?: string;
  /** 支持的生效策略。默认 ["single", "fallback"]。 */
  policies?: ProviderKind["policies"];
  /** 推理端点的基础地址（`/chat/completions` 由工厂接上）。 */
  baseUrl(provider: ProviderRow): string;
  /**
   * 这个账号推理用的 key。空字符串表示没有。
   *
   * 第二个参数是策略选中的那个账号：一个平台下有多个账号，key 是按账号取
   * 的，而 `provider` 只说明是哪个平台。
   */
  keyOf(provider: ProviderRow, accountId?: string): string;
  /**
   * 问上游要模型目录时带的鉴权头。不给就按 Bearer 发。
   *
   * 与推理那一条路分开：绝大多数上游两处一个样，但 Anthropic 那一族不是
   * （目录也只认 `x-api-key`），所以方言要说得出自己的头。
   */
  catalogAuth?(key: string): Record<string, string>;
  /** 模型目录。 */
  models(provider: ProviderRow): CatalogModel[];
  /** 额度视图。不给就是没有。 */
  quotas?(provider: ProviderRow, snapshot: HealthSnapshot): QuotaView[];
  /** 额度用尽了吗。不给就是不知道（false）。 */
  outOfCredits?(provider: ProviderRow, snapshot: HealthSnapshot): boolean;
  /** 额度什么时候回来（Unix 毫秒）。不给就是不知道（null）。 */
  recoverAt?(provider: ProviderRow, snapshot: HealthSnapshot): number | null;
  /** 凭据状态。不给就按 key 类的默认来。 */
  credential?(provider: ProviderRow): CredentialView;
  /**
   * 这个账号的凭据长什么样：有哪几段、面板上怎么填、按位置怎么写。
   *
   * 必填：一个种类不回答「凭据长什么样」，面板上就一条凭据也列不出来
   * （`credentialsOf` 的那一份就是这个）。漏填不会默认成什么，直接编译不过
   * —— 这是故意的：默认值就是第二个真相。
   */
  credentials: CredentialPlan;
}

/**
 * 登记一个开放平台。
 *
 * 生成的那个种类自带 dispatch：请求怎么发出去由工厂说，`router-proxy.ts`
 * 不再为它写一个 case。
 */
export function registerCompatiblePlatform(platform: CompatiblePlatform): ProviderKind {
  const kind: ProviderKind = {
    kind: platform.kind,
    label: platform.label,
    login: platform.login,
    needsRegion: platform.needsRegion,
    // 平台直接转发：agent 写的请求原样过去，会话相关的头也跟着过去。
    openPlatform: true,
    policies: platform.policies ?? ["single", "fallback"],
    ...(platform.defaultBaseUrl ? { defaultBaseUrl: platform.defaultBaseUrl } : {}),
    baseUrl: platform.baseUrl,
    inferWith: platform.inferWith,
    // 明文 key 也登记到注册表上：转发层与「问上游要模型目录」要的是同一把，
    // 各自去各家私有的 getter 取一遍就是两份知识。
    keyOf: platform.keyOf,
    ...(platform.catalogAuth ? { catalogAuth: platform.catalogAuth } : {}),
    credential: platform.credential ?? (() => missingCredential()),
    credentials: platform.credentials,
    models: platform.models,
    quotas: platform.quotas ?? (() => []),
    outOfCredits: platform.outOfCredits ?? (() => false),
    ...(platform.recoverAt ? { recoverAt: platform.recoverAt } : {}),
    dispatch: (ctx, body, route, dialect, stream, out) =>
      toOpenAiPlatform(ctx, body, route, dialect, stream, out, {
        log: platform.kind,
        what: platform.what ?? platform.label,
        chat: (openaiBody, headers, accountId, signal) => {
          const row = rowOf(accountId, platform.kind, route.platform);
          return openAiPlatformChat(
            {
              id: platform.kind,
              label: platform.label,
              base: platform.baseUrl(row),
              key: platform.keyOf(row, accountId),
            },
            openaiBody,
            headers,
            signal,
          );
        },
      }),
  };
  registerKind(kind);
  return kind;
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

/** 没给凭据钩子的平台：不知道，也没配。 */
function missingCredential(): CredentialView {
  return fromUpstreamStatus({ status: "missing" }, "api_key");
}
