import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  GetSystemStatusResponseSchema,
  GetUsageSummaryResponseSchema,
  ListMcpServersResponseSchema,
  ListUpstreamsResponseSchema,
  ListWebToolProvidersResponseSchema,
  McpServerSchema,
  UsageSummarySchema,
  UpstreamSchema,
  WebToolProviderSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { createAppRouter } from '@/router'
import { mockAdminClient } from '@/test/mock-transport'
import { makeTestQueryClient } from '@/test/render'

/**
 * 总览页。
 *
 * 总览不跨种类求和：余额（钱）、积分（点数）、套餐额度（百分比）单位不同，
 * 加起来没有意义。所以这里没有「可用余额」这一栏，也没有平台明细面板。
 */
function renderOverview(client: ReturnType<typeof mockAdminClient>) {
  const queryClient = makeTestQueryClient()
  const router = createAppRouter(queryClient)
  render(
    <QueryClientProvider client={queryClient}>
      <AdminClientProvider client={client}>
        <RouterProvider router={router} />
      </AdminClientProvider>
    </QueryClientProvider>
  )
}

function statusAndUsage() {
  return {
    GetSystemStatus: () =>
      create(GetSystemStatusResponseSchema, {
        version: '1.0.0',
        uptimeSec: 3600n,
        publishedModelCount: 3,
        upstreams: [],
      }),
    GetUsageSummary: () =>
      create(GetUsageSummaryResponseSchema, {
        total: create(UsageSummarySchema, {
          requests: 12n,
          succeeded: 10n,
          failed: 2n,
        }),
      }),
  }
}

describe('总览页', () => {
  it('没有「可用余额」这一栏', async () => {
    const client = mockAdminClient(statusAndUsage())

    renderOverview(client)

    await screen.findByRole(
      'heading',
      { name: '总览' },
      // 整套测试一起跑的时候慢一点，别在这儿翻车。
      { timeout: 5000 }
    )

    expect(screen.queryByText('可用余额')).not.toBeInTheDocument()
    expect(screen.queryAllByText(/1,?242\.50/)).toHaveLength(0)

    expect(screen.getAllByText('今日请求').length).toBeGreaterThan(0)
    expect(screen.getAllByText('主路由模型').length).toBeGreaterThan(0)
    expect(screen.getAllByText('运行时长').length).toBeGreaterThan(0)
  })

  it('统计面板显示已启用平台数、MCP 数量与搜索源数量', async () => {
    const client = mockAdminClient({
      ...statusAndUsage(),
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            create(UpstreamSchema, { id: 'a', label: 'A', enabled: true }),
            create(UpstreamSchema, { id: 'b', label: 'B', enabled: false }),
            create(UpstreamSchema, { id: 'c', label: 'C', enabled: true }),
          ],
        }),
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            create(McpServerSchema, { id: 'mcp-1', label: 'MCP 1' }),
            create(McpServerSchema, { id: 'mcp-2', label: 'MCP 2' }),
          ],
        }),
      ListWebToolProviders: () =>
        create(ListWebToolProvidersResponseSchema, {
          providers: [
            create(WebToolProviderSchema, { id: 'tavily', label: 'Tavily' }),
            create(WebToolProviderSchema, {
              id: 'brave',
              label: 'Brave',
              enabled: false,
            }),
          ],
        }),
    })

    renderOverview(client)

    const statsCard = (await screen.findByText('数量')).closest(
      '[data-slot="card"]'
    ) as HTMLElement
    expect(
      within(statsCard).getByText('已启用平台').parentElement
    ).toHaveTextContent('2')
    expect(within(statsCard).getByText('MCP').parentElement).toHaveTextContent('2')
    expect(
      within(statsCard).getByText('搜索源').parentElement
    ).toHaveTextContent('2')

    // 平台明细面板、每日签到都已移出总览。
    expect(screen.queryByText('每日签到')).not.toBeInTheDocument()
    expect(screen.queryByText('TokenRhythm')).not.toBeInTheDocument()
  })

  it('统计取数失败时显示错误，不假装成 0', async () => {
    const client = mockAdminClient({
      ...statusAndUsage(),
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, { upstreams: [] }),
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, { servers: [] }),
      ListWebToolProviders: () => {
        throw new ConnectError('搜索源读取失败', Code.Internal)
      },
    })

    renderOverview(client)

    await screen.findByText(/搜索源读取失败/, {}, { timeout: 5000 })
    await waitFor(() => {
      expect(screen.getByText('已启用平台').parentElement).toHaveTextContent('0')
    })
  })
})
