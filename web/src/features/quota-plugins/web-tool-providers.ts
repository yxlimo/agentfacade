import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  ListWebToolProvidersRequestSchema,
  SetWebToolProviderOrderRequestSchema,
  SetWebToolProviderStateRequestSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import { assertOk, describeErrorText } from '@/lib/errors'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import i18n from '@/lib/i18n'

export const webToolProviderKeys = queryKeys.webToolProviders

/**
 * 全部已实现搜索源的启用、聚合与顺序（ListWebToolProviders）。
 *
 * 服务端按「已启用在前（按配置顺序）、未启用在后（按目录顺序）」返回，
 * 面板照单渲染，不在前端再排一遍：排两遍迟早会不一致。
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
