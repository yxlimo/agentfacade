import { describe, expect, it } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'
import { PluginCapability } from '@/gen/agentfacade/admin/v1/admin_pb'

describe('invalidateServerData', () => {
  it('改了平台：插件相关查询也失效', () => {
    const client = new QueryClient()
    client.setQueryData(queryKeys.quotaPlugins.all, [])

    invalidateServerData(client, 'platforms')

    expect(
      client.getQueryState(queryKeys.quotaPlugins.all)?.isInvalidated,
    ).toBe(true)
  })
})

describe('PluginCapability', () => {
  it('webSearch 插件能力枚举已生成（阶段 4 契约值 9）', () => {
    expect(PluginCapability.WEB_SEARCH).toBe(9)
  })
})
