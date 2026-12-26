import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  GetUsageSummaryResponseSchema,
  ListUpstreamsResponseSchema,
  ListUsageEventsResponseSchema,
  UsageBucketSchema,
  UsageSummarySchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { createAppRouter } from '@/router'
import { mockAdminClient } from '@/test/mock-transport'
import { makeTestQueryClient } from '@/test/render'

const MODEL_KEY = 'qoder/qoder-claude-4-5'

function renderUsage(client: ReturnType<typeof mockAdminClient>) {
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

describe('用量页', () => {
  it('按模型面板原样显示 provider/model，筛选下拉也用这份 key', async () => {
    const requests: { model: string; window: string }[] = []
    const client = mockAdminClient({
      GetUsageSummary: () =>
        create(GetUsageSummaryResponseSchema, {
          total: create(UsageSummarySchema, { requests: 3n }),
          byModel: [
            create(UsageBucketSchema, {
              key: MODEL_KEY,
              summary: create(UsageSummarySchema, { requests: 3n }),
            }),
          ],
          byAgent: [
            create(UsageBucketSchema, {
              key: 'pi',
              summary: create(UsageSummarySchema, { requests: 3n }),
            }),
          ],
          byPrimaryRoute: [
            create(UsageBucketSchema, {
              key: 'my-main-route',
              summary: create(UsageSummarySchema, { requests: 3n }),
            }),
          ],
        }),
      ListUsageEvents: (input) => {
        requests.push({
          model: input.model ?? '',
          window: input.window ?? '',
        })
        return create(ListUsageEventsResponseSchema, { events: [] })
      },
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, { upstreams: [] }),
    })

    window.history.pushState({}, '', '/usage')
    renderUsage(client)
    const user = userEvent.setup()

    await screen.findByRole('heading', { name: '用量' }, { timeout: 5000 })
    // 按模型面板显示完整 provider/model，不截断也不剥前缀。
    expect(await screen.findByText(MODEL_KEY)).toBeInTheDocument()
    // 界面上的 agent 改为 Harness。
    expect(screen.getByText('按 Harness')).toBeInTheDocument()
    expect(screen.getByText('按主路由')).toBeInTheDocument()
    expect(screen.getByText('my-main-route')).toBeInTheDocument()
    expect(screen.queryByText('按 Harness 名')).not.toBeInTheDocument()
    expect(screen.getByText('按会话')).toBeInTheDocument()
    expect(screen.getByText('按主会话')).toBeInTheDocument()
    expect(screen.getByText('按子代理')).toBeInTheDocument()
    expect(screen.queryByText('按 agent')).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: '客户端' })).not.toBeInTheDocument()

    await waitFor(() => expect(requests).toHaveLength(1))

    // 打开模型筛选下拉，选项与显示都用 provider/model 原样。
    const modelTrigger = screen.getByText('全部模型').closest('button')
    expect(modelTrigger).not.toBeNull()
    await user.click(modelTrigger as HTMLElement)
    const option = await screen.findByRole('option', { name: MODEL_KEY })
    await user.click(option)

    await waitFor(() =>
      expect(requests[requests.length - 1]?.model).toBe(MODEL_KEY)
    )

    window.history.pushState({}, '', '/')
  })
  it('按会话、按主会话、按子代理卡片显示名字，未命名 id 回退成头尾省略标签', async () => {
    const client = mockAdminClient({
      GetUsageSummary: () =>
        create(GetUsageSummaryResponseSchema, {
          total: create(UsageSummarySchema, { requests: 3n }),
          byModel: [
            create(UsageBucketSchema, {
              key: 'qoder/glm-5',
              summary: create(UsageSummarySchema, { requests: 1n }),
            }),
          ],
          bySession: [
            create(UsageBucketSchema, {
              key: '主会话名字',
              summary: create(UsageSummarySchema, { requests: 2n }),
            }),
            create(UsageBucketSchema, {
              key: 'ses-long-id-1234567890abcdef',
              summary: create(UsageSummarySchema, { requests: 1n }),
            }),
          ],
          byParentSession: [
            create(UsageBucketSchema, {
              key: '父会话名字',
              summary: create(UsageSummarySchema, { requests: 2n }),
            }),
          ],
          bySubagent: [
            create(UsageBucketSchema, {
              key: 'reviewer @ 父会话名字',
              summary: create(UsageSummarySchema, { requests: 1n }),
            }),
          ],
        }),
      ListUsageEvents: () => create(ListUsageEventsResponseSchema, { events: [] }),
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, { upstreams: [] }),
    })

    window.history.pushState({}, '', '/usage')
    renderUsage(client)

    expect(await screen.findByText('主会话名字')).toBeInTheDocument()
    expect(screen.getByText('父会话名字')).toBeInTheDocument()
    expect(screen.getByText('reviewer @ 父会话名字')).toBeInTheDocument()
    expect(screen.getByText('未命名会话 ses-lo***abcdef')).toBeInTheDocument()
    expect(screen.getByText('qoder/glm-5')).toBeInTheDocument()
    expect(screen.queryByText('按 Harness 名')).not.toBeInTheDocument()

    window.history.pushState({}, '', '/')
  })

})
