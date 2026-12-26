import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  PluginState,
  AddAccountRequestSchema,
  AddPlatformRequestSchema,
  HeaderTemplateListSchema,
  PlatformBasesSchema,
  HeaderTemplateSchema,
  DeletePlatformRequestSchema,
  DeleteModelOverrideRequestSchema,
  ListModelOverridesRequestSchema,
  ListPlatformKindsRequestSchema,
  ListPluginsRequestSchema,
  InstallPluginFromGitRequestSchema,
  SetPluginCheckinEnabledRequestSchema,
  SetPluginStateRequestSchema,
  ModelOverrideSchema,
  RefreshPlatformModelsRequestSchema,
  SetModelOverridesRequestSchema,
  SetProviderKeysRequestSchema,
  UpdatePlatformRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { HeaderField } from '@/features/open-platforms/templates'
import type { OverrideInput } from '@/features/open-platforms/model-overrides'
import { useAdminClient } from '@/features/auth/client-provider'
import { assertOk, describeErrorText } from '@/lib/errors'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import i18n from '@/lib/i18n'

/** 全部插件登记表的查询键。键本身在 `lib/query-keys.ts` 里。 */
export const pluginKeys = queryKeys.quotaPlugins

/**
 * 服务端登记的全部插件（含停用与失败的清单行）。
 *
 * 插件列表页、平台行可见性、新增平台下拉都读这一份；不再有
 * 「额度插件」单独一口。凭据格子走 Plugin.fields（有 QUOTA 能力
 * 的插件才非空）。
 */
export function usePlugins() {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.quotaPlugins.all,
    queryFn: () => client.listPlugins(create(ListPluginsRequestSchema)),
  })
}

/** 开/关一个插件：目标态只有 ACTIVE / OFF，失败时服务端回 ok=false 原话。 */
export function useSetPluginState() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { pluginId: string; state: PluginStateValue }) => {
      const result = await client.setPluginState(
        create(SetPluginStateRequestSchema, {
          pluginId: input.pluginId,
          state: input.state,
        })
      )
      assertOk(result, i18n.t('quotaPlugins.setStateFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.stateSaved'))
    },
    onSettled: () => {
      // 开关变了：插件页与平台页（行藏不藏）都跟着变。
      invalidateServerData(queryClient, 'plugins')
    },
  })
}
type PluginStateValue = (typeof PluginState)[keyof typeof PluginState]

/**
 * 从 GitHub 下载一个插件。
 *
 * 不在这里弹 toast：成功清空输入与成功话、失败的服务端原话都摆在输入框那一行
 * （见插件列表页）。服务端回 ok=false 时把那句原话当失败抛出来，页面原样显示。
 * 新插件按服务端返回是 off，面板不自己启用。
 */
export function useInstallPluginFromGit() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (url: string) => {
      const result = await client.installPluginFromGit(
        create(InstallPluginFromGitRequestSchema, { url: url.trim() })
      )
      assertOk(result, i18n.t('quotaPlugins.installFromGitFailed'))
      return result
    },
    onSettled: () => {
      // 下载成了一个新插件：插件页那份要重取。
      invalidateServerData(queryClient, 'plugins')
    },
  })
}

/**
 * 开/关一个插件的签到。
 *
 * 只有带 BENEFITS 能力的插件才有这一格；关掉之后定时轮与「立即签到」都不再跑
 * 这个插件的签到。服务端回 ok=false 时把那句原话当失败说给用户。
 */
export function useSetPluginCheckinEnabled() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { pluginId: string; enabled: boolean }) => {
      const result = await client.setPluginCheckinEnabled(
        create(SetPluginCheckinEnabledRequestSchema, {
          pluginId: input.pluginId,
          enabled: input.enabled,
        })
      )
      assertOk(result, i18n.t('quotaPlugins.checkinSetFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.checkinSaved'))
    },
    onSettled: () => {
      // 开关在插件那一行上（Plugin.checkinEnabled）：插件页那份要重取。
      invalidateServerData(queryClient, 'plugins')
    },
  })
}
/** 平台类型的查询键。键本身在 `lib/query-keys.ts` 里。 */
export const platformKindKeys = queryKeys.platformKinds

/**
 * 建平台时能选的类型（方言）。
 *
 * 清单是服务端登记的：面板不写死「openai / anthropic」这两条。服务端加一种
 * 方言，下拉与卡片就跟着多一种；面板旧了、清单里有它不认识的 kind，就摆 raw
 * 值（说不准的地方见 `platform-kinds.ts`）。
 */
export function useListPlatformKinds() {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.platformKinds.all,
    queryFn: () => client.listPlatformKinds(create(ListPlatformKindsRequestSchema)),
  })
}

/**
 * 加一个开放平台。
 *
 * 只建空平台：不接 key、不接模型清单（那是后面的事）。服务端说 id 不行就是不行
 * —— 面板不自己写一套 id 规则，失败是一次 Connect 错误（`describeError` 翻）。
 *
 * 错误不在这里弹 toast：新增的表单在弹窗里，错误显示在表单旁边更显眼（弹窗里
 * 那句见 platform-dialog.tsx）。
 */
export function useAddPlatform() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      id: string
      label: string
      baseUrl: string
      /** 模型清单接口：填了整段用它；空（或没给）= 后端取 baseUrl + /models。 */
      modelsUrl?: string
      /** 用哪一类适配器：清单里的一个 kind。 */
      kind: string
      /** 转发时注入的头：每次都发完整列表（开放平台才有）。 */
      headers?: HeaderField[]
      /** API 开放平台的协议 base（协议 key -> URL）：至少一个，插件平台不给。 */
      bases?: Record<string, string>
      /** API 开放平台的默认协议，必须是 bases 的 key。 */
      defaultProtocol?: string
      /** 选填：填了就在同一次保存里连建账号并写入这把 api_key。 */
      apiKey?: string
    }) => {
      const init: MessageInitShape<typeof AddPlatformRequestSchema> = {
        id: input.id,
        label: input.label,
        baseUrl: input.baseUrl,
        // Add 的 models_url 是普通 string（无 presence）：空串照发，后端把空串
        // 当「没给」处理、默认取 baseUrl + /models。所以没填也放这一格。
        modelsUrl: (input.modelsUrl ?? '').trim(),
        kind: input.kind,
        // API 开放平台必填：bases 与 default_protocol 一起发（插件平台不给这两格）。
        ...(input.bases !== undefined ? { bases: { ...input.bases } } : {}),
        ...(input.defaultProtocol !== undefined
          ? { defaultProtocol: input.defaultProtocol }
          : {}),
        headers: (input.headers ?? []).map((header) =>
          create(HeaderTemplateSchema, {
            name: header.name,
            value: header.value,
          })
        ),
      }
      const added = await client.addPlatform(
        create(AddPlatformRequestSchema, init)
      )
      const apiKey = (input.apiKey ?? '').trim()
      if (!apiKey) return added
      // 一步到位：不再加新 RPC，前端多调两次现有口子。
      const account = await client.addAccount(
        create(AddAccountRequestSchema, { platform: input.id, alias: '' })
      )
      await client.setProviderKeys(
        create(SetProviderKeysRequestSchema, {
          upstreamId: account.id,
          keys: [apiKey],
        })
      )
      return added
    },
    onSuccess: () => {
      toast.success(i18n.t('openPlatforms.toastAdded'))
    },
    onSettled: () => {
      // 平台表多了一行；一步到位时账号与凭据也一并建了。
      invalidateServerData(queryClient, 'platforms', 'accounts', 'credentials')
    },
  })
}

/**
 * 改一个开放平台。
 *
 * 整单提交：名字、地址一起发。模型目录不由用户管（开放平台的目录
 * 一律从上游拉），额度插件按地址匹配（都不是用户填的格），所以这一单里
 * 没有这两摊。
 *
 * 插件注册平台不提交地址：调用方整格不给（`undefined`）
 * —— 给空串在这条 RPC 上就是「清空那一格」（合同里 string 没有 presence 位，
 * 约定写在 `UpdatePlatformRequest` 的注释里）。不给的那格这里不往消息里放。
 *
 * `traitsFromCommon` 同理：它是 optional bool，不给 = 别动这一格。只有用户动过
 * 开关才带。
 */
export function useUpdatePlatform() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      /** 行定位主键：必填。更新只认它，路由文本变了也找得到同一行 */
      primaryId: bigint
      /** 改了路由地址时带新值：optional `route_address`，不给 = 不改 */
      routeAddress?: string
      /** 改了平台方言时带新值：optional `kind`，空串/不给都不出现，不拿空串当有效值。 */
      kind?: string
      label: string
      baseUrl?: string
      /**
       * 模型清单接口：没给 = 别动这一格；给了空串 = 清空（走默认 baseUrl + /models）。
       * 与 baseUrl 同形：optional string，空串与缺席是两种意思。
       */
      modelsUrl?: string
      traitsFromCommon?: boolean
      /**
       * 注入头完整列表：没给 = 这一格别动；给了空列表 = 清空。
       * 开放平台每次保存都带，插件注册平台不带。
       */
      headers?: HeaderField[]
      /**
       * 协议 base 集合（协议 key -> URL）：没给 = 别动这一格；
       * 给了就发展平后的 items map（带 presence 包装 PlatformBases）。
       */
      bases?: Record<string, string>
      /** 默认协议：optional string，没给 = 别动这一格。 */
      defaultProtocol?: string
      /** 平台行级开关：optional bool，没给 = 别动这一格。 */
      enabled?: boolean
    }) => {
      const init: MessageInitShape<typeof UpdatePlatformRequestSchema> = {
        primaryId: input.primaryId,
        label: input.label,
        // optional string：不给 = 不改路由地址；给了才换。
        ...(input.routeAddress !== undefined
          ? { routeAddress: input.routeAddress }
          : {}),
        // optional string：只发非空值，空串/空白/undefined 都不出现。
        ...(input.kind !== undefined && input.kind.trim() !== ''
          ? { kind: input.kind }
          : {}),
      }
      if (input.baseUrl !== undefined) init.baseUrl = input.baseUrl
      // optional string：不放 = 别动这一格；放空串 = 清空、回默认。判据与 baseUrl 同形。
      if (input.modelsUrl !== undefined) init.modelsUrl = input.modelsUrl
      // optional bool：不放就是「别动这一格」。关掉时给的是 false，与不放不一样。
      if (input.traitsFromCommon !== undefined) {
        init.traitsFromCommon = input.traitsFromCommon
      }
      // PlatformBases 包一层：没给 = 别动这一格；给了就发协议 key -> URL 的 map。
      if (input.bases !== undefined) {
        init.bases = create(PlatformBasesSchema, { items: { ...input.bases } })
      }
      // optional string：不放就是「别动这一格」。
      if (input.defaultProtocol !== undefined) {
        init.defaultProtocol = input.defaultProtocol
      }
      // optional bool：不放就是「别动这一格」。关掉时给的是 false，与不放不一样。
      if (input.enabled !== undefined) {
        init.enabled = input.enabled
      }
      // HeaderTemplateList 包一层：没给 = 别动这一格；给了空列表 = 清空。
      if (input.headers !== undefined) {
        init.headers = create(HeaderTemplateListSchema, {
          items: input.headers.map((header) =>
            create(HeaderTemplateSchema, {
              name: header.name,
              value: header.value,
            })
          ),
        })
      }
      return await client.updatePlatform(
        create(UpdatePlatformRequestSchema, init)
      )
    },
    onSuccess: () => {
      toast.success(i18n.t('openPlatforms.toastSaved'))
    },
    onSettled: () => {
      // 名字、地址都是平台那一行上的字段。
      // id 可能变了：账号行上挂的平台 id 跟着换，两摊一起失效。
      invalidateServerData(queryClient, 'platforms', 'accounts')
    },
  })
}

/**
 * 删一个开放平台。
 *
 * 服务端连它名下的账号、凭据、额度、冷却一起删。主路由模型不跟着删，
 * 错误照服务端返回的话显示。
 */
export function useDeletePlatform() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { id: string }) => {
      return await client.deletePlatform(
        create(DeletePlatformRequestSchema, { id: input.id })
      )
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: () => {
      toast.success(i18n.t('openPlatforms.toastDeleted'))
    },
    onSettled: () => {
      // 服务端连它名下的账号、凭据、额度一起删；失败也重取一次，看清服务端那份真值。
      invalidateServerData(queryClient, 'platforms', 'accounts')
    },
  })
}

/**
 * 手动拉一次上游的模型目录。
 *
 * 拉不到不是错误：ok=false 时原来那份目录留着。失败在这里弹 toast 报原因
 * （用服务端给的 message）；成功不另出提示，目录与更新时间本身就是回执。
 *
 * 拉完目录与拉取时刻都在服务端那边（ListUpstreams 的 Upstream 上那三格），
 * 面板不自己留一份：留一份就会跟服务端那份对不上（拉失败的时候尤其明显）。
 */
export function useRefreshPlatformModels() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { platformId: string }) => {
      const result = await client.refreshPlatformModels(
        create(RefreshPlatformModelsRequestSchema, {
          platformId: input.platformId,
        })
      )
      assertOk(result, i18n.t('openPlatforms.refreshModelsFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSettled: () => {
      // 目录与上次拉取时刻在平台那一行上；ok=false 时服务端也记了这次问过。
      invalidateServerData(queryClient, 'platforms')
    },
  })
}

/**
 * 某个平台「人给模型写的元数据」。
 *
 * 目录本身来自 `ListModels`（`useCatalogModels`），这里只管人工那部分：哪些模型
 * 是人工补进来的、各自写了哪几格。模板平台与开放平台都有这一份。
 */
export function useModelOverrides(platformId: string) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.modelOverrides.of(platformId),
    queryFn: () =>
      client.listModelOverrides(
        create(ListModelOverridesRequestSchema, { platformId })
      ),
    enabled: platformId.trim() !== '',
    retry: false,
  })
}

/**
 * 存某个平台的自定义模型。
 *
 * SetModelOverrides 按 id 覆盖：发来的每一条同 id 的换掉、新 id 的加进来，没发
 * 来的条目原封不动。所以弹窗一次只发当前在改的那一条，别的那几条不会被碰到。
 *
 * 错误不在这里弹 toast：弹窗不关、把服务端那句话摆在弹窗里更显眼（它会说清是
 * 哪一格不合法）。成功也不弹：弹窗关掉本身就是「存上了」。
 *
 * 失败是一次 Connect 错误（这一族方法没有 ok / message 两格），`describeError`
 * 会把它翻成人话。
 */
export function useSetModelOverrides() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      platformId: string
      overrides: OverrideInput[]
    }) => {
      return await client.setModelOverrides(
        create(SetModelOverridesRequestSchema, {
          platformId: input.platformId,
          overrides: input.overrides.map((item) =>
            create(ModelOverrideSchema, item)
          ),
        })
      )
    },
    onSettled: () => {
      // 目录、平台那行、人工那一份都是这一笔改的。失败里服务端也可能只写了一部分。
      invalidateServerData(queryClient, 'modelOverrides')
    },
  })
}

/**
 * 删一条人工条目。
 *
 * 覆盖语义下「没发来」不再等于删，删要有自己这一条路。这条不存在时服务端回
 * 一次 Connect 错误（不是静默成功），弹窗把 `describeError` 那句话显示出来。
 */
export function useDeleteModelOverride() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { platformId: string; modelId: string }) =>
      await client.deleteModelOverride(
        create(DeleteModelOverrideRequestSchema, {
          platformId: input.platformId,
          modelId: input.modelId,
        })
      ),
    onSettled: () => {
      // 人工那一份少了一条：目录、平台那行也跟着变。
      invalidateServerData(queryClient, 'modelOverrides')
    },
  })
}
