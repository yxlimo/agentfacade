/**
 * 面板读的服务端数据，每一份的查询键。
 *
 * 键单独放一处：几份数据是互相牵着的（改一个账号，平台那份答复里也变了），
 * 键散在各家文件里就会互相 import 绕成环，而且「改完哪些查询该重取」也没法
 * 集中写一遍。谁读哪一份、改完谁失效，见 `lib/server-data.ts`。
 *
 * 各 feature 仍然按自己的名字导出这些键（`upstreamKeys` 之类），别处 import
 * 的地方不用改。
 */
export const queryKeys = {
  /** 平台列表：平台、它名下的账号、策略、状态，都在同一份答复里。 */
  upstreams: {
    all: ['upstreams'] as const,
  },
  /** 账号名下的凭据。 */
  accounts: {
    all: ['accounts'] as const,
    credentials: (accountId: string) =>
      ['accounts', accountId, 'credentials'] as const,
  },
  /**
   * 额度：余额、积分、套餐。
   *
   * `all(id)` 是一家上游那一份（空串是「所有上游」那一次全量）；
   * `root` 是这一整摊的前缀，失效时用它（一家一家列不出来）。
   */
  balances: {
    root: ['balance'] as const,
    all: (upstreamId: string) => ['balance', upstreamId] as const,
  },
  /** 今天的签到状态：所有账号共用一份。 */
  benefits: {
    all: ['benefits'] as const,
  },
  /** 主路由模型。 */
  publishedModels: {
    all: ['published-models'] as const,
  },
  /**
   * 上游的模型目录。
   *
   * 键里带着上游的状态：状态变了目录也变了（关着的上游不返回目录），键不
   * 变的界面会留着上一次那份。
   */
  catalog: {
    all: ['catalog'] as const,
    models: (upstreamId: string, state: number) =>
      ['catalog', upstreamId, state] as const,
  },
  /**
   * 平台一级「人给模型写的元数据」：自定义模型那一份。
   *
   * 一个平台一份（平台 id 在键里）：模板平台与开放平台共用同一份。
   */
  modelOverrides: {
    root: ['model-overrides'] as const,
    of: (platformId: string) => ['model-overrides', platformId] as const,
  },
  /** 总览那份状态：网关概况、各平台的可用情况与额度概况。 */
  system: {
    status: ['system', 'status'] as const,
    usage: (upstreamId: string, window: string) =>
      ['system', 'usage', upstreamId, window] as const,
  },
  /** 配置项。 */
  config: {
    all: ['config'] as const,
    /** 网关前门的 API KEY：与配置项分开一份，但归在配置这摊前缀下一起失效。 */
    gatewayApiKey: ['config', 'gateway-api-key'] as const,
  },
  /** 上游拒绝的统计：按时间窗一份（分组表与按归类的合计在同一份答复里）。 */
  upstreamErrors: {
    all: (window: string, upstreamStatus: number, offset: number, limit: number) =>
      ['upstream-errors', window, upstreamStatus, offset, limit] as const,
  },
  /** 服务端登记的全部插件（ListPlugins）：插件列表页、平台行可见性都读这一份。 */
  quotaPlugins: {
    all: ['plugins'] as const,
    /**
     * ZCode 插件页专属领取状态：一个账号一份（claimStatus 的结果，
     * 投放与验证码配置都在里面）。挂在插件名下是因为领取面现在是
     * 插件的 actions，不再是平台行上的东西。
     */
    zcodeClaim: {
      all: ['plugins', 'zcode-claim'] as const,
      of: (accountId: string) => ['plugins', 'zcode-claim', accountId] as const,
    },
  },
  /** 建平台时能选的类型（方言）：新增平台那一格选类型、平台卡片说类型用。 */
  platformKinds: {
    all: ['platform-kinds'] as const,
  },
  /**
   * 账号类型，以及每种类型要填哪几格凭据。
   *
   * 填凭据那几格由服务端的种类声明说：面板不留自己的那张表（留了就有一份
   * 知识两处会走样，同一个平台会有几种叫法）。
   */
  providerKinds: {
    all: ['provider-kinds'] as const,
  },
  /** MCP 服务器清单：MCP 管理页与增删改后的重取。 */
  mcpServers: {
    all: ['mcp-servers'] as const,
  },
  /** Web 搜索源的启用、聚合与顺序：web-tools 设置弹框里那一份。 */
  webToolProviders: {
    all: ['web-tool-providers'] as const,
    /** 可添加的模板目录：与已添加列表同一摊，改完一起重取。 */
    templates: ['web-tool-providers', 'templates'] as const,
  },
  /** 缓存保持的会话清单：服务端那一份保持集合与心跳状态。 */
  cacheKeep: {
    all: ['chat-cache-keep'] as const,
    page: (limit: number, offset: number) =>
      ['chat-cache-keep', limit, offset] as const,
  },
} as const
