import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  ListUpstreamErrorsResponseSchema,
  UpstreamErrorGroupSchema,
  UpstreamErrorStatusTotalSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { createAppRouter } from '@/router'
import { mockAdminClient } from '@/test/mock-transport'
import { makeTestQueryClient } from '@/test/render'

/**
 * 页面接线：状态码 TAB 与翻页必须真的把 upstreamStatus / offset 发给后端，
 * 并保持时间窗；链接里带了 window 时初始请求就要用上。
 */
describe('错误统计页的请求参数', () => {
  it('切状态码 TAB 发 upstreamStatus 并复位 offset，翻页带 offset 且保持时间窗', async () => {
    const requests: {
      window: string
      limit: number
      offset: number
      upstreamStatus: number
    }[] = []

    const client = mockAdminClient({
      ListUpstreamErrors: (input) => {
        requests.push({
          window: input.window ?? '',
          limit: input.limit ?? 0,
          offset: input.offset ?? 0,
          upstreamStatus: input.upstreamStatus ?? 0,
        })
        return create(ListUpstreamErrorsResponseSchema, {
          groups: [
            create(UpstreamErrorGroupSchema, {
              upstreamId: 'qoder',
              model: 'qoder-claude-4-5',
              upstreamStatus: input.upstreamStatus || 403,
              message: 'blocked',
              count: 1n,
            }),
          ],
          byStatus: [
            create(UpstreamErrorStatusTotalSchema, {
              upstreamStatus: 429,
              count: 8n,
            }),
            create(UpstreamErrorStatusTotalSchema, {
              upstreamStatus: 403,
              count: 12n,
            }),
          ],
          total: 120n,
        })
      },
    })

    window.history.pushState({}, '', '/errors?window=7d')
    const queryClient = makeTestQueryClient()
    const router = createAppRouter(queryClient)
    const user = userEvent.setup()

    render(
      <QueryClientProvider client={queryClient}>
        <AdminClientProvider client={client}>
          <RouterProvider router={router} />
        </AdminClientProvider>
      </QueryClientProvider>
    )

    await screen.findByRole('heading', { name: '错误统计' }, { timeout: 5000 })
    expect(
      await screen.findByRole('link', { name: '错误统计' }, { timeout: 5000 })
    ).toBeInTheDocument()

    await waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toEqual({
      window: '7d',
      limit: 50,
      offset: 0,
      upstreamStatus: 0,
    })
    expect(await screen.findByText('共 120 组')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: /429/ }))
    await waitFor(() =>
      expect(requests[requests.length - 1]).toEqual({
        window: '7d',
        limit: 50,
        offset: 0,
        upstreamStatus: 429,
      })
    )

    await user.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() =>
      expect(requests[requests.length - 1]).toEqual({
        window: '7d',
        limit: 50,
        offset: 50,
        upstreamStatus: 429,
      })
    )

    window.history.pushState({}, '', '/')
  })
  it('未带 window 时默认请求 24h，空结果按空态渲染而不是吞掉请求', async () => {
    const requests: { window: string; limit: number; offset: number; upstreamStatus: number }[] = []
    const client = mockAdminClient({
      ListUpstreamErrors: (input) => {
        requests.push({
          window: input.window ?? '',
          limit: input.limit ?? 0,
          offset: input.offset ?? 0,
          upstreamStatus: input.upstreamStatus ?? 0,
        })
        return create(ListUpstreamErrorsResponseSchema, {
          groups: [],
          byStatus: [],
          total: 0n,
        })
      },
    })
    window.history.pushState({}, '', '/errors')
    const queryClient = makeTestQueryClient()
    const router = createAppRouter(queryClient)

    render(
      <QueryClientProvider client={queryClient}>
        <AdminClientProvider client={client}>
          <RouterProvider router={router} />
        </AdminClientProvider>
      </QueryClientProvider>
    )

    await screen.findByText('这段时间没有上游拒绝的记录')
    expect(requests).toEqual([
      { window: '24h', limit: 50, offset: 0, upstreamStatus: 0 },
    ])
    window.history.pushState({}, '', '/')
  })
})
