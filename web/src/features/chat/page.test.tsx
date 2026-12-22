import { create } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ListPublishedModelsResponseSchema,
  PublishedModelSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'
import { ChatPage } from './index'
import { Route as ChatRoute } from '@/routes/_authenticated/chat'

function modelsResponse() {
  return create(ListPublishedModelsResponseSchema, {
    models: [
      create(PublishedModelSchema, {
        id: 'qwen',
        displayName: 'Qwen',
        published: true,
        effortOptions: ['low', 'high'],
      }),
      create(PublishedModelSchema, {
        id: 'hidden',
        displayName: 'Hidden',
        published: false,
      }),
    ],
  })
}

function client() {
  return mockAdminClient({
    ListPublishedModels: () => modelsResponse(),
  })
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function streamOf(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

type FetchInit = RequestInit & { body?: string }

interface ChatCall {
  url: string
  body: {
    sessionId?: string
    model: string
    messages: { role: string; content: unknown[] }[]
    maxSteps?: number
    effort?: string
  }
}

interface SessionFixture {
  list?: unknown
  details?: Record<string, unknown>
}

function fetchMock(
  handler: (call: ChatCall, init: FetchInit) => Response | Promise<Response>,
  sessions?: SessionFixture
) {
  const calls: ChatCall[] = []
  const gets: { url: string; init?: RequestInit }[] = []
  const mock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const urlText = String(url)
    if (!init?.body) {
      gets.push({ url: urlText, init })
      if (urlText === '/admin/chat/sessions') {
        return jsonResponse(sessions?.list ?? { sessions: [] })
      }
      const detailMatch = /^\/admin\/chat\/sessions\/(.+)$/.exec(urlText)
      if (detailMatch) {
        const detail = sessions?.details?.[decodeURIComponent(detailMatch[1])]
        if (detail) return jsonResponse(detail)
        return jsonResponse({ message: '会话不存在' }, 404)
      }
      return jsonResponse({ message: 'not found' }, 404)
    }
    const call: ChatCall = {
      url: urlText,
      body: JSON.parse(String(init.body)),
    }
    calls.push(call)
    return handler(call, init as FetchInit)
  })
  vi.stubGlobal('fetch', mock)
  return { mock, calls, gets }
}

async function chooseModel(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByLabelText('聊天模型'))
  await user.click(await screen.findByRole('option', { name: 'Qwen' }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  globalThis.localStorage?.clear()
})

describe('聊天页', () => {
  it('没选模型时输入框禁用，选了模型才能发', async () => {
    const user = userEvent.setup({ delay: null })
    const { calls } = fetchMock(() =>
      streamOf(
        frame('text_delta', { delta: '收到' }) +
          frame('finish', { reason: 'stop' })
      )
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByRole('heading', { name: '聊天' })).toBeInTheDocument()
    const input = screen.getByLabelText('输入消息')
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()

    await chooseModel(user)
    expect(screen.getByLabelText('输入消息')).toBeEnabled()
    // 未发布的模型不列出来。
    expect(screen.queryByRole('option', { name: 'Hidden' })).not.toBeInTheDocument()

    await user.type(screen.getByLabelText('输入消息'), '你好')
    await user.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].url).toBe('/admin/chat/stream')
    expect(calls[0].body.sessionId).toMatch(/^chat-/)
    expect(calls[0].body).toMatchObject({
      model: 'qwen',
      maxSteps: 8,
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    })
    expect(await screen.findByText('收到')).toBeInTheDocument()
  })

  it('工具卡显示工具名、参数与结果', async () => {
    const user = userEvent.setup({ delay: null })
    fetchMock(() =>
      streamOf(
        frame('tool_call', {
          toolCallId: 'c1',
          toolName: 'echo',
          args: { q: 'hi' },
        }) +
          frame('tool_result', {
            toolCallId: 'c1',
            toolName: 'echo',
            result: 'pong',
            isError: true,
          }) +
          frame('finish', { reason: 'stop' })
      )
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '跑工具')
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(await screen.findByText('echo')).toBeInTheDocument()
    expect(screen.getByText('工具失败')).toBeInTheDocument()
    // 工具卡默认折叠：摘要行能看到工具名与状态，参数与结果收在折叠项里。
    const card = screen.getByText('echo').closest('details')
    expect(card).not.toBeNull()
    expect(card).not.toHaveAttribute('open')
    await user.click(screen.getByText('echo'))
    expect(card).toHaveAttribute('open')
    expect(screen.getByText('pong')).toBeInTheDocument()
    expect(screen.getByText('pong')).toHaveAttribute('data-error', 'true')
    expect(screen.getByText(/"q": "hi"/)).toBeInTheDocument()
    expect(screen.getByText('参数')).toBeInTheDocument()
    expect(screen.getByText('结果')).toBeInTheDocument()
  })

  it('/compact 用压缩端点返回的消息替换线程', async () => {
    const user = userEvent.setup({ delay: null })
    const captured: { body?: ChatCall['body'] } = {}
    const { calls } = fetchMock((call) => {
      if (call.url === '/admin/chat/compact') {
        captured.body = call.body
        return jsonResponse({
          summary: '摘要',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '摘要' }] },
            { role: 'assistant', content: [{ type: 'text', text: '尾部' }] },
          ],
        })
      }
      return streamOf(frame('finish', { reason: 'stop' }))
    })
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '早')
    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(calls).toHaveLength(1))

    await user.type(screen.getByLabelText('输入消息'), '/compact')
    await user.click(screen.getByRole('button', { name: '发送' }))

    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1].url).toBe('/admin/chat/compact')
    expect(captured.body).toMatchObject({ model: 'qwen' })
    expect(captured.body?.sessionId).toBe(calls[0].body.sessionId)
    expect(captured.body?.messages[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: '早' }],
    })
    // 压缩命令本身没有作为普通消息发出去。
    expect(screen.queryByText('/compact')).not.toBeInTheDocument()
    expect(await screen.findByText('摘要')).toBeInTheDocument()
    expect(await screen.findByText('尾部')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('早')).not.toBeInTheDocument())
  })

  it('压缩失败保留原线程并给出重试', async () => {
    const user = userEvent.setup({ delay: null })
    let compactAttempts = 0
    fetchMock((call) => {
      if (call.url === '/admin/chat/compact') {
        compactAttempts += 1
        return jsonResponse({ message: '压缩坏了' }, 500)
      }
      return streamOf(frame('finish', { reason: 'stop' }))
    })
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '早')
    await user.click(screen.getByRole('button', { name: '发送' }))
    await screen.findByText('早')

    await user.type(screen.getByLabelText('输入消息'), '/compact')
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('压缩坏了')
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.getByText('早')).toBeInTheDocument()
    expect(compactAttempts).toBe(1)
  })

  it('流式生成时停止会中止请求并保留消息', async () => {
    const user = userEvent.setup({ delay: null })
    let signal: AbortSignal | null | undefined
    fetchMock((_call, init) => {
      signal = init.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(frame('start', { runId: 'r', model: 'qwen' }))
          )
          init.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'))
          })
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '等')
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(await screen.findByText('等')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: '停止' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument()
    )
    // 停止要真的把请求的中止信号拉起来，而不只是把按钮换掉。
    expect(signal?.aborted).toBe(true)
    expect(screen.getByText('等')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('带预置提示词时输入框预填该文本、获得焦点且不自动发送，发送后请求含该文本', async () => {
    const user = userEvent.setup({ delay: null })
    const { calls } = fetchMock(() =>
      streamOf(frame('finish', { reason: 'stop' }))
    )
    renderWithClient({
      client: client(),
      children: <ChatPage prefillPrompt='帮我新增一个平台：' />,
    })

    const input = screen.getByLabelText('输入消息')
    expect(input).toHaveValue('帮我新增一个平台：')

    await chooseModel(user)
    // 选中模型后焦点回到输入框，且在点发送之前没有发出请求。
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(calls).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '帮我新增一个平台：' }] },
    ])
  })

  it('不带预置提示词时输入框为空', async () => {
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByRole('heading', { name: '聊天' })).toBeInTheDocument()
    expect(screen.getByLabelText('输入消息')).toHaveValue('')
  })
  it('composer 底部工具条有模型、档位、上下文与发送，未选档位不传 effort、选了就带 effort，并在一轮后刷新会话列表', async () => {
    const user = userEvent.setup({ delay: null })
    const { calls, gets } = fetchMock(() =>
      streamOf(
        frame('text_delta', { delta: '好' }) + frame('finish', { reason: 'stop' })
      )
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    const input = await screen.findByLabelText('输入消息')
    await chooseModel(user)
    // 模型、档位、上下文都在文本域下方同一条工具条上，发送按钮在最右。
    const effortTrigger = await screen.findByLabelText('思考档位')
    const modelTrigger = screen.getByLabelText('聊天模型')
    const contextText = screen.getByText(/上下文 \d+ 字符/)
    const sendButton = screen.getByRole('button', { name: '发送' })
    for (const control of [modelTrigger, effortTrigger, contextText, sendButton]) {
      expect(
        input.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    }
    // 页面标题区不再有模型下拉：只有一个聊天模型选择器。
    expect(screen.getAllByLabelText('聊天模型')).toHaveLength(1)

    await user.type(input, '第一句')
    await user.click(sendButton)
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).not.toHaveProperty('effort')

    await user.click(effortTrigger)
    await user.click(await screen.findByRole('option', { name: 'high' }))
    await user.type(screen.getByLabelText('输入消息'), '第二句')
    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1].body.effort).toBe('high')

    // 每轮结束后重新拉会话列表（挂载时一次 + 轮次完成后至少再一次）。
    await waitFor(() =>
      expect(
        gets.filter((get) => get.url === '/admin/chat/sessions').length
      ).toBeGreaterThanOrEqual(2)
    )
  })

  it('助手文本按 markdown 渲染：标题、列表与代码块', async () => {
    const user = userEvent.setup({ delay: null })
    const markdown = [
      '# 标题',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '```',
      'code line',
      '```',
    ].join('\n')
    fetchMock(() =>
      streamOf(
        frame('text_delta', { delta: markdown }) +
          frame('finish', { reason: 'stop' })
      )
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '给我 markdown')
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(
      await screen.findByRole('heading', { name: '标题' })
    ).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByText('code line')).toBeInTheDocument()
    expect(screen.queryByText('# 标题')).not.toBeInTheDocument()
  })

  it('点会话标签拉取该会话并替换消息，切到新对话后选中新的空会话', async () => {
    const user = userEvent.setup({ delay: null })
    const { gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: {
          sessions: [
            {
              id: 'chat-b',
              title: '会话二',
              model: 'qwen',
              createdAt: '2026-01-02T00:00:00Z',
              updatedAt: '2026-01-02T01:00:00Z',
              messageCount: 2,
            },
            {
              id: 'chat-a',
              title: '会话一',
              model: 'qwen',
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T01:00:00Z',
              messageCount: 2,
            },
          ],
        },
        details: {
          'chat-b': {
            version: 1,
            id: 'chat-b',
            model: 'qwen',
            createdAt: '2026-01-02T00:00:00Z',
            updatedAt: '2026-01-02T01:00:00Z',
            messages: [
              { role: 'user', content: [{ type: 'text', text: '二的问题' }] },
              { role: 'assistant', content: [{ type: 'text', text: '二的回复' }] },
            ],
          },
          'chat-a': {
            version: 1,
            id: 'chat-a',
            model: 'qwen',
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T01:00:00Z',
            messages: [
              { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
              { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
            ],
          },
        },
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    await user.click(await screen.findByRole('tab', { name: '会话二' }))
    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    expect(screen.getByText('二的问题')).toBeInTheDocument()
    expect(screen.queryByText('一的回复')).not.toBeInTheDocument()
    expect(
      gets.some((get) => get.url === '/admin/chat/sessions/chat-b')
    ).toBe(true)
    expect(
      screen.getByRole('tab', { name: '会话二' })
    ).toHaveAttribute('aria-selected', 'true')
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe(
      'chat-b'
    )

    await user.click(screen.getByRole('button', { name: '新对话' }))
    expect(screen.queryByText('二的回复')).not.toBeInTheDocument()
    expect(
      screen.getByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')
    const newId = globalThis.localStorage?.getItem('agentfacade.chat.sessionId')
    expect(newId).toMatch(/^chat-/)
    expect(newId).not.toBe('chat-b')
  })

  it('组件卸载重挂载后按 localStorage 的 sessionId 恢复上次会话', async () => {
    globalThis.localStorage?.setItem(
      'agentfacade.chat.sessionId',
      'chat-keep'
    )
    const { gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: {
          sessions: [
            {
              id: 'chat-keep',
              title: '保留的会话',
              model: 'qwen',
              createdAt: '2026-01-03T00:00:00Z',
              updatedAt: '2026-01-03T01:00:00Z',
              messageCount: 2,
            },
          ],
        },
        details: {
          'chat-keep': {
            version: 1,
            id: 'chat-keep',
            model: 'qwen',
            createdAt: '2026-01-03T00:00:00Z',
            updatedAt: '2026-01-03T01:00:00Z',
            messages: [
              { role: 'user', content: [{ type: 'text', text: '保留的问题' }] },
              {
                role: 'assistant',
                content: [{ type: 'text', text: '恢复的回复' }],
              },
            ],
          },
        },
      }
    )

    const first = renderWithClient({
      client: client(),
      children: <ChatPage />,
    })
    expect(await screen.findByText('恢复的回复')).toBeInTheDocument()
    first.unmount()

    renderWithClient({ client: client(), children: <ChatPage /> })
    expect(await screen.findByText('恢复的回复')).toBeInTheDocument()
    expect(screen.getByText('保留的问题')).toBeInTheDocument()
    expect(
      gets.filter((get) => get.url === '/admin/chat/sessions/chat-keep').length
    ).toBeGreaterThanOrEqual(2)
  })
})

describe('聊天路由的 prompt 参数', () => {
  it('validateSearch 把 prompt 留成字符串，没有时是 undefined', () => {
    const validate = ChatRoute.options.validateSearch as (
      search: Record<string, unknown>
    ) => { prompt: string | undefined }
    expect(validate({ prompt: '帮我新增一个平台：' })).toEqual({
      prompt: '帮我新增一个平台：',
    })
    expect(validate({})).toEqual({ prompt: undefined })
    expect(validate({ prompt: null })).toEqual({ prompt: undefined })
    expect(validate({ prompt: 42 })).toEqual({ prompt: '42' })
  })
})
