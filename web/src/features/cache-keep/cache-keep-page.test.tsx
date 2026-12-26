import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { createAppRouter } from '@/router'
import { mockAdminClient } from '@/test/mock-transport'
import { makeTestQueryClient } from '@/test/render'

const KEPT_SESSION = {
  sessionId: 's-kept',
  title: '会话甲',
  model: 'model-a',
  updatedAt: '2026-01-01T08:00:00.000Z',
  kept: true,
  lastHeartbeatAt: '2026-01-01T08:30:00.000Z',
  nextHeartbeatAt: '2026-01-01T08:35:00.000Z',
  lastError: '上游拒绝了心跳',
}

const OTHER_SESSION = {
  sessionId: 's-other',
  title: '会话乙',
  model: 'model-b',
  updatedAt: '2026-01-02T09:00:00.000Z',
  kept: false,
  lastHeartbeatAt: null,
  nextHeartbeatAt: null,
  lastError: null,
}

type FetchCall = { url: string; method: string; body: string | undefined }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function stubFetch(
  handler: (call: FetchCall) => Response | Promise<Response>
) {
  const calls: FetchCall[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String(input)
    const call: FetchCall = {
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    return handler(call)
  })
  vi.stubGlobal('fetch', fetchMock)
  return calls
}

function renderCacheKeepPage() {
  const queryClient = makeTestQueryClient()
  const router = createAppRouter(queryClient)
  render(
    <QueryClientProvider client={queryClient}>
      <AdminClientProvider client={mockAdminClient({})}>
        <RouterProvider router={router} />
      </AdminClientProvider>
    </QueryClientProvider>
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.pushState({}, '', '/')
})

describe('缓存保持页', () => {
  it('侧边栏有缓存保持入口，页面列出会话并显示已保持会话的心跳与错误', async () => {
    const calls = stubFetch(() =>
      jsonResponse({ sessions: [KEPT_SESSION, OTHER_SESSION] })
    )
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    const keptBox = await screen.findByRole('checkbox', {
      name: '保持缓存 会话甲',
    })
    expect(calls[0].url).toBe('/admin/chat/cache-keep?limit=20&offset=0')
    expect(screen.getByRole('link', { name: '缓存保持' })).toHaveAttribute(
      'href',
      expect.stringContaining('/cache-keep')
    )
    expect(keptBox).toHaveAttribute('aria-checked', 'true')
    expect(
      screen.getByRole('checkbox', { name: '保持缓存 会话乙' })
    ).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('会话甲')).toBeInTheDocument()
    expect(screen.getByText('model-a')).toBeInTheDocument()
    // 服务端已保持的那行才有心跳时刻与错误文案，未保持的行没有心跳记录。
    expect(screen.getByText(/最近心跳/)).toBeInTheDocument()
    expect(screen.getByText(/下次心跳/)).toBeInTheDocument()
    expect(screen.getByText('上游拒绝了心跳')).toBeInTheDocument()
    expect(screen.getByText('已保持')).toBeInTheDocument()
    expect(screen.getByText('未保持')).toBeInTheDocument()
    // 没改之前不能保存。
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('勾选变化保存时只提交勾中的会话，保存后状态按服务端答复刷新', async () => {
    const calls = stubFetch((call) => {
      if (call.method === 'POST') {
        return jsonResponse({
          sessions: [
            { ...KEPT_SESSION, kept: false, lastError: null },
            {
              ...OTHER_SESSION,
              kept: true,
              lastHeartbeatAt: '2026-01-03T10:00:00.000Z',
              nextHeartbeatAt: '2026-01-03T10:05:00.000Z',
            },
          ],
        })
      }
      return jsonResponse({ sessions: [KEPT_SESSION, OTHER_SESSION] })
    })
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()
    const user = userEvent.setup()

    await user.click(
      await screen.findByRole('checkbox', { name: '保持缓存 会话甲' })
    )
    await user.click(
      screen.getByRole('checkbox', { name: '保持缓存 会话乙' })
    )
    expect(screen.getAllByText('待保存')).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST')
      expect(post?.url).toBe('/admin/chat/cache-keep')
      expect(post?.body).toBe(
        JSON.stringify({ sessionIds: ['s-other'] })
      )
    })
    // 保存后草稿清掉：状态徽章按新答复走，保存按钮回到不可点。
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    )
    expect(screen.queryByText('待保存')).not.toBeInTheDocument()
    expect(
      screen.getByRole('checkbox', { name: '保持缓存 会话乙' })
    ).toHaveAttribute('aria-checked', 'true')
    expect(
      screen.getByRole('checkbox', { name: '保持缓存 会话甲' })
    ).toHaveAttribute('aria-checked', 'false')
  })

  it('取消勾选后点恢复到服务端状态，勾选回到服务端那份且不发请求', async () => {
    const calls = stubFetch(() =>
      jsonResponse({ sessions: [KEPT_SESSION, OTHER_SESSION] })
    )
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()
    const user = userEvent.setup()

    const keptBox = await screen.findByRole('checkbox', {
      name: '保持缓存 会话甲',
    })
    await user.click(keptBox)
    expect(keptBox).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('待保存')).toBeInTheDocument()

    await user.click(
      screen.getByRole('button', { name: '恢复到服务端状态' })
    )

    expect(keptBox).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('待保存')).not.toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0)
  })

  it('没有会话时显示空态', async () => {
    stubFetch(() => jsonResponse({ sessions: [] }))
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    expect(await screen.findByText('还没有会话')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('接口报错时显示错误文案，不显示空态', async () => {
    stubFetch(() => jsonResponse({ message: '缓存接口炸了' }, 500))
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    expect(await screen.findByText(/缓存接口炸了/)).toBeInTheDocument()
    expect(screen.queryByText('还没有会话')).not.toBeInTheDocument()
  })
  it('默认每页 20 条，翻页带 limit 与 offset 并显示总页数', async () => {
    const calls = stubFetch((call) => {
      const url = new URL(call.url, 'http://localhost')
      const offset = Number(url.searchParams.get('offset') ?? 0)
      return jsonResponse({
        sessions: Array.from({ length: offset === 0 ? 20 : 5 }, (_, index) => ({
          ...OTHER_SESSION,
          sessionId: `s-${offset + index}`,
          title: `会话 ${offset + index}`,
        })),
        total: 25,
        keptSessionIds: [],
      })
    })
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()
    const user = userEvent.setup()

    await screen.findByText('第 1 页，共 2 页')
    expect(calls[0].url).toBe('/admin/chat/cache-keep?limit=20&offset=0')

    await user.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({ url: '/admin/chat/cache-keep?limit=20&offset=20' })
      )
    })
    expect(await screen.findByText('第 2 页，共 2 页')).toBeInTheDocument()
  })

  it('改每页条数后回到第 1 页按新的 limit 拉取', async () => {
    const calls = stubFetch(() =>
      jsonResponse({ sessions: [OTHER_SESSION], total: 25, keptSessionIds: [] })
    )
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()
    await screen.findByText('第 1 页，共 2 页')
    const user = userEvent.setup()

    await user.click(screen.getByRole('combobox', { name: '每页条数' }))
    await user.click(await screen.findByRole('option', { name: '50' }))
    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({ url: '/admin/chat/cache-keep?limit=50&offset=0' })
      )
    })
    expect(screen.getByText('第 1 页，共 1 页')).toBeInTheDocument()
  })

  it('跨页勾选草稿不丢，保存提交完整 keptSessionIds 与改动', async () => {
    const keptSessionIds = ['s-1', 's-offpage']
    const calls = stubFetch((call) => {
      if (call.method === 'POST') {
        return jsonResponse({
          sessions: [{ ...KEPT_SESSION, kept: false }],
          total: 3,
          keptSessionIds: ['s-offpage', 's-3'],
        })
      }
      const url = new URL(call.url, 'http://localhost')
      const offset = Number(url.searchParams.get('offset') ?? 0)
      return jsonResponse({
        sessions:
          offset === 0
            ? [
                { ...KEPT_SESSION, sessionId: 's-1', title: '会话甲' },
                { ...OTHER_SESSION, sessionId: 's-2', title: '会话乙' },
              ]
            : [{ ...OTHER_SESSION, sessionId: 's-3', title: '会话丙' }],
        total: 25,
        keptSessionIds,
      })
    })
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()
    const user = userEvent.setup()

    await user.click(
      await screen.findByRole('checkbox', { name: '保持缓存 会话甲' })
    )
    await user.click(screen.getByRole('button', { name: '下一页' }))
    await user.click(
      await screen.findByRole('checkbox', { name: '保持缓存 会话丙' })
    )
    await user.click(screen.getByRole('button', { name: '上一页' }))

    // 回到第一页，之前那次取消勾选还留着。
    expect(
      await screen.findByRole('checkbox', { name: '保持缓存 会话甲' })
    ).toHaveAttribute('aria-checked', 'false')
    expect(screen.getAllByText('待保存')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST')
      expect(post?.url).toBe('/admin/chat/cache-keep')
      expect(post?.body).toBe(
        JSON.stringify({ sessionIds: ['s-offpage', 's-3'] })
      )
    })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    )
    expect(screen.queryByText('待保存')).not.toBeInTheDocument()
  })

  it('加载中不显示空态', async () => {
    stubFetch(() => new Promise<Response>(() => {}))
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    expect(await screen.findByText('正在加载会话…')).toBeInTheDocument()
    expect(screen.queryByText('还没有会话')).not.toBeInTheDocument()
  })

  it('后端 title 就等于 session id 时主标题显示未命名会话加头尾省略的 id', async () => {
    const longId = 'ses-long-id-1234567890abcdef'
    stubFetch(() =>
      jsonResponse({
        sessions: [{ ...OTHER_SESSION, sessionId: longId, title: longId }],
      })
    )
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    expect(
      await screen.findByRole('checkbox', {
        name: '保持缓存 未命名会话 ses-lo***abcdef',
      })
    ).toBeInTheDocument()
    expect(screen.getByText('未命名会话 ses-lo***abcdef')).toBeInTheDocument()
    // 未命名行不再重复摆一行完整 id。
    expect(screen.queryByText(longId)).not.toBeInTheDocument()
  })

  it('带中文空格和标点的会话名原样显示为主标题', async () => {
    stubFetch(() =>
      jsonResponse({
        sessions: [
          { ...OTHER_SESSION, title: '修复 登录：缓存（测试）' },
        ],
      })
    )
    window.history.pushState({}, '', '/cache-keep')
    renderCacheKeepPage()

    expect(
      await screen.findByRole('checkbox', {
        name: '保持缓存 修复 登录：缓存（测试）',
      })
    ).toBeInTheDocument()
    expect(screen.getByText('修复 登录：缓存（测试）')).toBeInTheDocument()
  })
})
