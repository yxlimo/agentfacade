import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  AddWebToolProviderRequestSchema,
  ListWebToolProviderTemplatesRequestSchema,
  ListWebToolProvidersRequestSchema,
  RemoveWebToolProviderRequestSchema,
  SetWebToolProviderOrderRequestSchema,
  SetWebToolProviderStateRequestSchema,
  TestWebToolProviderRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { assertOk, describeErrorText } from '@/lib/errors'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import i18n from '@/lib/i18n'

export const webToolProviderKeys = queryKeys.webToolProviders

/**
 * 已添加的搜索源行（含停用的）：ListWebToolProviders。
 *
 * 服务端按什么顺序返回面板就照什么顺序渲染，不在前端再排一遍：排两遍迟早会不一致。
 * 停用只影响聚合与排序能不能动，行仍留在列表里，直到被移除。
 */
export function useWebToolProviders(enabled = true) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.webToolProviders.all,
    enabled,
    retry: false,
    queryFn: () =>
      client.listWebToolProviders(create(ListWebToolProvidersRequestSchema)),
  })
}

/**
 * 全部可添加的搜索源模板（ListWebToolProviderTemplates）。
 *
 * 模板不是已添加行：添加弹窗里的可选项要在面板侧再减掉已添加的 id，
 * 减完的差集才是这一次能选的。
 */
export function useWebToolProviderTemplates(enabled = true) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.webToolProviders.templates,
    enabled,
    retry: false,
    queryFn: () =>
      client.listWebToolProviderTemplates(
        create(ListWebToolProviderTemplatesRequestSchema),
      ),
  })
}

/** 从模板目录添加一个搜索源：成功后以服务端刷新为准（新行 enabled 与 aggregate 为 true）。 */
export function useAddWebToolProvider() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { id: string }) => {
      const result = await client.addWebToolProvider(
        create(AddWebToolProviderRequestSchema, { id: input.id }),
      )
      assertOk(result, i18n.t('quotaPlugins.webProviderAddFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.webProviderSaved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'webToolProviders')
    },
  })
}

/** 移除一个已添加的搜索源：成功后该行从主列表消失，并回到添加弹窗的可选模板。 */
export function useRemoveWebToolProvider() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { id: string }) => {
      const result = await client.removeWebToolProvider(
        create(RemoveWebToolProviderRequestSchema, { id: input.id }),
      )
      assertOk(result, i18n.t('quotaPlugins.webProviderRemoveFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.webProviderSaved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'webToolProviders')
    },
  })
}

/**
 * 改一个搜索源的启用 / 聚合开关。
 *
 * 只发改到的那一格：另一格不带，服务端就当「没说要改」。
 * optional 字段不放就是缺席，放了就发——跟 SetPluginCheckinEnabled 同形。
 * 失败时 toast 报服务端给的错（机器码翻成人话），不摆成功状态；
 * onSettled 照常失效，让界面回到服务端那份真值。
 */
export function useSetWebToolProviderState() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      id: string
      enabled?: boolean
      aggregate?: boolean
    }) => {
      const init: { id: string; enabled?: boolean; aggregate?: boolean } = {
        id: input.id,
      }
      if (input.enabled !== undefined) init.enabled = input.enabled
      if (input.aggregate !== undefined) init.aggregate = input.aggregate
      const result = await client.setWebToolProviderState(
        create(SetWebToolProviderStateRequestSchema, init)
      )
      assertOk(result, i18n.t('quotaPlugins.webProviderStateFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.webProviderSaved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'webToolProviders')
    },
  })
}

/** 重排已启用搜索源的顺序：发完整排列，服务端校验不是排列就整单拒绝。 */
export function useSetWebToolProviderOrder() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { ids: string[] }) => {
      const result = await client.setWebToolProviderOrder(
        create(SetWebToolProviderOrderRequestSchema, { ids: input.ids })
      )
      assertOk(result, i18n.t('quotaPlugins.webProviderOrderFailed'))
      return result
    },
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
    onSuccess: (result) => {
      toast.success(result.message || i18n.t('quotaPlugins.webProviderSaved'))
    },
    onSettled: () => {
      invalidateServerData(queryClient, 'webToolProviders')
    },
  })
}

/** 测试一个搜索源：ok / message / result 原样交给弹框，不替服务端吞错误。 */
export function useTestWebToolProvider() {
  const client = useAdminClient()
  return useMutation({
    mutationFn: (input: { id: string; query: string; numResults: number }) =>
      client.testWebToolProvider(
        create(TestWebToolProviderRequestSchema, {
          id: input.id,
          query: input.query,
          numResults: input.numResults,
        })
      ),
    onError: (error) => {
      toast.error(describeErrorText(error, i18n.t))
    },
  })
}
