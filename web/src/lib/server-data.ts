import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import {
  PluginCapability,
  PluginState,
  type Plugin,
  type Upstream,
} from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 服务端的数据分这几摊。
 *
 * 这是一条规矩的唯一一处：mutation 只说「我改了哪摊数据」，改完该重新取哪些
 * 查询由下面那张表查出来。每个 mutation 各写一遍 key 就是每处都可能少写一个，
 * 少写的那一处当下不会报错，只是界面上看不见刚改的东西、要手动刷页面。
 */
export type ServerData =
  /** 平台表：增删改一个平台、它的模型目录、它的生效策略。 */
  | 'platforms'
  /** 账号行：增删改、开关、别名、权重。 */
  | 'accounts'
  /** 账号名下的凭据：贴 key、登录成功、试一条凭据。 */
  | 'credentials'
  /** 额度：余额、积分、套餐额度。 */
  | 'quotas'
  /** 今天的签到状态。 */
  | 'benefits'
  /** ZCode 插件页领取状态：领过之后按钮要变「已领取」。 */
  | 'pluginZcodeClaim'
  /** 主路由模型。 */
  | 'publishedModels'
  /** 配置项。 */
  | 'config'
  /** 人给模型写的元数据：自定义模型那一份。 */
  | 'modelOverrides'
  /** 人给模型写的元数据：自定义模型那一份。 */
  | 'modelOverrides'
  /** 全部插件的登记态（开关、能力）：插件页与平台行可见性都读这一份。 */
  | 'plugins'
  /** MCP 服务器清单。 */
  | 'mcpServers'
  /** Web 搜索源的启用、聚合与顺序（与配置项那一份同源，改一处两处一起失效）。 */
  | 'webToolProviders'
/**
 * 账号那一行牵着的查询。
 *
 * 账号在平台那份答复里（`Upstream.accounts`，带着凭据条数与状态）、在账号那份
 * 答复里（凭据）、在总览里、在额度页里（一个账号一张卡）。凭据是账号行的一部分
 * （写着凭据条数、可不可用），所以凭据变了这份也一样失效。
 */
const accountReaders = [
  queryKeys.upstreams.all,
  queryKeys.accounts.all,
  queryKeys.system.status,
  queryKeys.balances.root,
] as const

/**
 * 每一摊数据由哪些查询在读。
 *
 * 加一摊数据就加一行；加一个读数据的查询，记得回头看看它读的那摊在不在表里。
 */
const readers: Record<ServerData, readonly (readonly unknown[])[]> = {
  // 平台那份答复（带账号）、总览（按平台列可用情况）、额度页（按上游分卡片）、
  // 模型目录（开放平台的目录就是平台上那份 models）。额度插件列表按平台地址
  // 匹配，平台改了地址插件也就换了，一并失效。
  platforms: [
    queryKeys.upstreams.all,
    queryKeys.system.status,
    queryKeys.balances.root,
    queryKeys.catalog.all,
    queryKeys.quotaPlugins.all,
  ],
  accounts: accountReaders,
  credentials: accountReaders,
  // 额度页那份，和总览里按平台给的那几行。额度变了平台那份答复也变了（平台上
  // 带着额度快照与结论），所以额度也读平台那一份。
  quotas: [
    queryKeys.balances.root,
    queryKeys.system.status,
    queryKeys.upstreams.all,
    queryKeys.quotaPlugins.zcodeClaim.all,
  ],
  // 自定义模型那一份是平台一级的：改完平台答复（Upstream.modelOverrides）变了、
  // 目录（ListModels 按它算）变了、人工那一份自己也变了。发布模型页的「继承后
  // 的值」也是按目录现算的，所以那一份也要重取。
  modelOverrides: [
    queryKeys.upstreams.all,
    queryKeys.catalog.all,
    queryKeys.modelOverrides.root,
    queryKeys.publishedModels.all,
  ],
  benefits: [queryKeys.benefits.all],
  // 领取状态按账号分，但失效时一把全失效：没有谁需要只重取某一个账号。
  pluginZcodeClaim: [queryKeys.quotaPlugins.zcodeClaim.all],
  publishedModels: [queryKeys.publishedModels.all],
  config: [queryKeys.config.all, queryKeys.system.status],
  // 插件开关变了：插件页那份要重取，平台页那份也跟着变（行藏不藏由 state 定）。
  plugins: [queryKeys.quotaPlugins.all, queryKeys.upstreams.all],
  // MCP 服务器清单只读这一份。
  mcpServers: [queryKeys.mcpServers.all],
  webToolProviders: [
    queryKeys.webToolProviders.all,
    queryKeys.webToolProviders.templates,
    queryKeys.config.all,
  ],
}

/**
 * 改完之后让读这些数据的查询重新取数。
 *
 * 在 mutation 的 onSettled 里调：有的失败里服务端已经改了一半（删平台是先删
 * 指着它的模型再删平台），所以失败也重取一次，看见的就还是服务端那份真值。
 */
export function invalidateServerData(
  queryClient: QueryClient,
  ...changed: ServerData[]
): void {
  // 同一份键只发一次：invalidateQueries 默认会取消正在跑的那次重取再重来，
  // 同一份数据被几个 mutation 一起失效时，重复发就成了互相打断。
  const seen = new Set<string>()
  for (const data of changed) {
    for (const key of readers[data]) {
      const id = JSON.stringify(key)
      if (seen.has(id)) continue
      seen.add(id)
      void queryClient.invalidateQueries({ queryKey: key })
    }
  }
}

/**
 * 平台行是否显示：用户自建行（plugin_ids 为空）与开放平台行始终显示；
 * 插件注册的平台行仅在关联插件全部停用时隐藏（插件清单未到时按显示处理）。
 */
export function platformVisibleFor(
  row: Pick<Upstream, 'pluginIds' | 'pluginRegistered'>,
  plugins: readonly Pick<Plugin, 'id' | 'state' | 'capabilities'>[]
): boolean {
  const ids = row.pluginIds ?? []
  if (ids.length === 0) return true
  if (!row.pluginRegistered) return true
  return ids.some((id) => {
    const plugin = plugins.find((item) => item.id === id)
    return plugin === undefined || plugin.state !== PluginState.OFF
  })
}

/**
 * 平台关联插件的派生事实。
 *
 * - `pluginPlatform`：平台由插件清单注册（后端 plugin_registered）；其未由插件
 *   提供的字段不在面板展示或提交。
 * - `quotaPlugin`：第一个带 QUOTA 能力的关联插件（凭据格使用其 fields/label）。
 * - `canLogin`：存在启用中且带 LOGIN 能力的关联插件。
 */
export function platformPluginFacts(
  row: Pick<Upstream, 'pluginIds' | 'pluginRegistered'>,
  plugins: readonly Plugin[]
): { pluginPlatform: boolean; quotaPlugin?: Plugin; canLogin: boolean } {
  const byId = pluginsById(plugins)
  const attached = (row.pluginIds ?? [])
    .map((id) => byId.get(id))
    .filter((plugin): plugin is Plugin => plugin !== undefined)
  return {
    pluginPlatform: row.pluginRegistered,
    quotaPlugin: attached.find((plugin) =>
      plugin.capabilities.includes(PluginCapability.QUOTA)
    ),
    canLogin: attached.some(
      (plugin) =>
        plugin.state !== PluginState.OFF &&
        plugin.capabilities.includes(PluginCapability.LOGIN)
    ),
  }
}

/** 插件 id → 条目：各页共用一份索引，别处各自建表。 */
export function pluginsById(
  plugins: readonly Plugin[]
): Map<string, Plugin> {
  return new Map(plugins.map((plugin) => [plugin.id, plugin]))
}
