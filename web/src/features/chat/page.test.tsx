import { create } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ListPublishedModelsResponseSchema,
  PublishedModelSchema,
  ModelMetadataSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'
import { ChatPage } from './index'
import { ChatHttpError, postChatSessionClose, postChatSessionRename } from './api'
import { Route as ChatRoute } from '@/routes/_authenticated/chat'

interface ModelOptions {
  contextWindow?: number
  effectiveContextWindow?: number
  effortOptions?: string[]
  effectiveEffortOptions?: string[]
}

function modelsResponse(options: ModelOptions = {}) {
  const effective =
    options.effectiveContextWindow !== undefined ||
    options.effectiveEffortOptions !== undefined
      ? create(ModelMetadataSchema, {
          ...(options.effectiveContextWindow !== undefined
            ? { contextWindow: options.effectiveContextWindow }
            : {}),
          effortOptions: options.effectiveEffortOptions ?? [],
        })
      : undefined
  return create(ListPublishedModelsResponseSchema, {
    models: [
      create(PublishedModelSchema, {
        id: 'qwen',
        displayName: 'Qwen',
        published: true,
        effortOptions: options.effortOptions ?? ['low', 'high'],
        ...(options.contextWindow !== undefined
          ? { contextWindow: options.contextWindow }
          : {}),
        ...(effective ? { effective } : {}),
      }),
      create(PublishedModelSchema, {
        id: 'hidden',
        displayName: 'Hidden',
        published: false,
      }),
    ],
  })
}

function client(options: ModelOptions = {}) {
  return mockAdminClient({
    ListPublishedModels: () => modelsResponse(options),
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
  closeStatus?: number
  renameStatus?: number
  // 列表请求先等这个 Promise（持久化时机用例用来卡住初始化）
  listGate?: Promise<void>
}
function sessionSummary(id: string, title: string) {
  return {
    id,
    title,
    model: 'qwen',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T01:00:00Z',
    messageCount: 2,
  }
}

function sessionDetail(id: string, messages: unknown[]) {
  return {
    version: 1,
    id,
    model: 'qwen',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T01:00:00Z',
    messages,
  }
}

function fetchMock(
  handler: (call: ChatCall, init: FetchInit) => Response | Promise<Response>,
  sessions?: SessionFixture
) {
  const calls: ChatCall[] = []
  const gets: { url: string; init?: RequestInit }[] = []
  const closes: { url: string; init?: RequestInit }[] = []
  const renames: { url: string; init?: RequestInit }[] = []
  const mock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const urlText = String(url)
    if (init?.method === 'POST' && urlText.endsWith('/close')) {
      closes.push({ url: urlText, init })
      const closeMatch = /^\/admin\/chat\/sessions\/(.+)\/close$/.exec(urlText)
      const closeId = closeMatch ? decodeURIComponent(closeMatch[1]) : ''
      // 与服务端一致：没有落盘记录的会话 close 返回 404。
      if (sessions?.closeStatus && sessions.closeStatus >= 400) {
        return jsonResponse({ message: '归档失败' }, sessions.closeStatus)
      }
      if (!closeId || !sessions?.details?.[closeId]) {
        return jsonResponse({ message: '会话不存在' }, 404)
      }
      return jsonResponse({ ok: true })
    }
    if (init?.method === 'POST' && urlText.endsWith('/rename')) {
      renames.push({ url: urlText, init })
      const renameMatch = /^\/admin\/chat\/sessions\/(.+)\/rename$/.exec(urlText)
      const renameId = renameMatch ? decodeURIComponent(renameMatch[1]) : ''
      if (sessions?.renameStatus && sessions.renameStatus >= 400) {
        return jsonResponse({ message: '重命名失败' }, sessions.renameStatus)
      }
      if (!renameId || !sessions?.details?.[renameId]) {
        return jsonResponse({ message: '会话不存在' }, 404)
      }
      const renameBody = JSON.parse(String(init.body ?? '{}')) as { title?: string }
      return jsonResponse({ ok: true, id: renameId, title: renameBody.title ?? '' })
    }
    if (!init?.body) {
      gets.push({ url: urlText, init })
      if (urlText === '/admin/chat/sessions') {
        await sessions?.listGate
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
  return { mock, calls, gets, closes, renames }
}

async function chooseModel(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByLabelText('聊天模型'))
  await user.click(await screen.findByRole('option', { name: 'Qwen' }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  globalThis.localStorage?.clear()
  vi.restoreAllMocks()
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
    // 发送是纯图标按钮：无文字，只有 ArrowUp 图标，无障碍名仍是「发送」。
    const sendButton = screen.getByRole('button', { name: '发送' })
    expect(sendButton).toHaveTextContent('')
    expect(sendButton.querySelector('svg')).toHaveClass('lucide-arrow-up')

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

    // 本轮结束后面板自动折叠：工具卡收在「执行过程」里，摘要只露次数徽标。
    const panelButton = await screen.findByRole('button', { name: /执行过程/ })
    await waitFor(() =>
      expect(panelButton).toHaveAttribute('aria-expanded', 'false')
    )
    expect(screen.getByText('工具 1 次')).toBeInTheDocument()
    expect(screen.queryByText('echo')).not.toBeInTheDocument()
    await user.click(panelButton)
    expect(panelButton).toHaveAttribute('aria-expanded', 'true')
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
    // 停止是纯图标按钮：无障碍名仍是「停止」，图标是方块。
    const stopButton = screen.getByRole('button', { name: '停止' })
    expect(stopButton).toHaveTextContent('')
    expect(stopButton.querySelector('svg')).toHaveClass('lucide-square')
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
    const contextText = screen.getByLabelText('上下文')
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

  it('关闭当前会话调用 close 接口归档并回到上一个停留的会话', async () => {
    const user = userEvent.setup({ delay: null })
    const { closes } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: {
          sessions: [sessionSummary('chat-b', '会话二'), sessionSummary('chat-a', '会话一')],
        },
        details: {
          'chat-a': sessionDetail('chat-a', [
            { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
          ]),
          'chat-b': sessionDetail('chat-b', [
            { role: 'user', content: [{ type: 'text', text: '二的问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '二的回复' }] },
          ]),
        },
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    await user.click(await screen.findByRole('tab', { name: '会话二' }))
    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: '会话一' }))
    expect(await screen.findByText('一的回复')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '关闭当前会话' }))

    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: '会话二' })
      ).toHaveAttribute('aria-selected', 'true')
    )
    expect(closes).toHaveLength(1)
    expect(closes[0].url).toBe('/admin/chat/sessions/chat-a/close')
    expect(closes[0].init?.method).toBe('POST')
    expect(screen.queryByRole('tab', { name: '会话一' })).not.toBeInTheDocument()
    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-b')
  })

  it('关闭当前会话且没有历史时回到新会话', async () => {
    const user = userEvent.setup({ delay: null })
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-a')
    const { closes } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: { sessions: [sessionSummary('chat-a', '会话一')] },
        details: {
          'chat-a': sessionDetail('chat-a', [
            { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
          ]),
        },
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    expect(await screen.findByText('一的回复')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '关闭当前会话' }))

    expect(
      await screen.findByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')
    expect(closes.map((close) => close.url)).toEqual([
      '/admin/chat/sessions/chat-a/close',
    ])
    expect(screen.queryByText('一的回复')).not.toBeInTheDocument()
    const newId = globalThis.localStorage?.getItem('agentfacade.chat.sessionId')
    expect(newId).toMatch(/^chat-/)
    expect(newId).not.toBe('chat-a')
  })

  it('关闭未落盘的新会话时 close 返回 404 也能回到上一个已停留会话', async () => {
    const user = userEvent.setup({ delay: null })
    const { closes } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: { sessions: [sessionSummary('chat-a', '会话一')] },
        details: {
          'chat-a': sessionDetail('chat-a', [
            { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
          ]),
        },
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    await user.click(await screen.findByRole('tab', { name: '会话一' }))
    expect(await screen.findByText('一的回复')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '新对话' }))
    expect(
      screen.getByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')

    await user.click(screen.getByRole('button', { name: '关闭当前会话' }))

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: '会话一' })).toHaveAttribute(
        'aria-selected',
        'true'
      )
    )
    expect(closes).toHaveLength(1)
    expect(closes[0].url).toMatch(/^\/admin\/chat\/sessions\/chat-[^/]+\/close$/)
    expect(await screen.findByText('一的回复')).toBeInTheDocument()
  })

  it('关闭接口返回非 404 错误时停留在当前会话并提示错误', async () => {
    const user = userEvent.setup({ delay: null })
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-a')
    const { closes } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: { sessions: [sessionSummary('chat-a', '会话一')] },
        details: {
          'chat-a': sessionDetail('chat-a', [
            { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
          ]),
        },
        closeStatus: 500,
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    expect(await screen.findByText('一的回复')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '关闭当前会话' }))

    expect(await screen.findByTestId('chat-session-error')).toHaveTextContent('归档失败')
    expect(closes).toHaveLength(1)
    expect(screen.getByRole('tab', { name: '会话一' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByText('一的回复')).toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-a')
  })

  it('上下文显示为紧凑形式且 effective 字段优先于旧字段', async () => {
    const user = userEvent.setup({ delay: null })
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-long')
    const longText = 'x'.repeat(8000)
    fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: { sessions: [sessionSummary('chat-long', '长会话')] },
        details: {
          'chat-long': sessionDetail('chat-long', [
            { role: 'assistant', content: [{ type: 'text', text: longText }] },
          ]),
        },
      }
    )
    renderWithClient({
      client: client({
        contextWindow: 128000,
        effectiveContextWindow: 1000000,
        effortOptions: ['low'],
        effectiveEffortOptions: ['high', 'max'],
      }),
      children: <ChatPage />,
    })
    expect(await screen.findByRole('heading', { name: '聊天' })).toBeInTheDocument()
    const context = screen.getByLabelText('上下文')
    // 8000 字符约 2K token，上限取 effective 的 1M 而不是旧字段的 128K。
    await waitFor(() => expect(context).toHaveTextContent('2K/1M'))

    await user.click(await screen.findByLabelText('思考档位'))
    expect(await screen.findByRole('option', { name: 'high' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'max' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'low' })).not.toBeInTheDocument()
  })

  it('effective 缺失时上下文与思考档位回退旧字段', async () => {
    const user = userEvent.setup({ delay: null })
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    renderWithClient({
      client: client({ contextWindow: 128000, effortOptions: ['low', 'high'] }),
      children: <ChatPage />,
    })
    await chooseModel(user)
    expect(screen.getByLabelText('上下文')).toHaveTextContent('0/128K')
    await user.click(screen.getByLabelText('思考档位'))
    expect(await screen.findByRole('option', { name: 'low' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'high' })).toBeInTheDocument()
  })

  it('执行过程面板在会话加载后默认折叠，展开能看到推理、中间文本与工具，末尾文本保留在面板外', async () => {
    const user = userEvent.setup({ delay: null })
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-a')
    fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      {
        list: { sessions: [sessionSummary('chat-a', '会话一')] },
        details: {
          'chat-a': sessionDetail('chat-a', [
            { role: 'user', content: [{ type: 'text', text: '问题' }] },
            {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: '推理内容XYZ' },
                { type: 'text', text: '中间文本' },
                {
                  type: 'tool-call',
                  toolCallId: 'c1',
                  toolName: 'echo',
                  args: { q: 'hi' },
                  result: 'pong',
                },
                { type: 'text', text: '最终报告' },
              ],
            },
          ]),
        },
      }
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    expect(await screen.findByText('最终报告')).toBeInTheDocument()
    expect(screen.getByText('问题')).toBeInTheDocument()
    expect(screen.getByTestId('chat-process-panel')).toBeInTheDocument()
    const panelButton = screen.getByRole('button', { name: /执行过程/ })
    expect(panelButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('推理 1 段')).toBeInTheDocument()
    expect(screen.getByText('工具 1 次')).toBeInTheDocument()
    expect(screen.queryByText('推理内容XYZ')).not.toBeInTheDocument()
    expect(screen.queryByText('中间文本')).not.toBeInTheDocument()
    expect(screen.queryByText('echo')).not.toBeInTheDocument()

    await user.click(panelButton)
    expect(panelButton).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('推理内容XYZ')).toBeInTheDocument()
    expect(screen.getByTestId('chat-reasoning')).toBeInTheDocument()
    expect(screen.getByText('中间文本')).toBeInTheDocument()
    expect(screen.getByText('echo')).toBeInTheDocument()

    await user.click(panelButton)
    expect(panelButton).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('推理内容XYZ')).not.toBeInTheDocument()
    expect(screen.getByText('最终报告')).toBeInTheDocument()
  })

  it('执行过程面板运行中默认展开，结束后自动折叠且保留最后文本', async () => {
    const user = userEvent.setup({ delay: null })
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    fetchMock(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '跑过程')
    await user.click(screen.getByRole('button', { name: '发送' }))
    expect(await screen.findByText('跑过程')).toBeInTheDocument()

    controller!.enqueue(
      new TextEncoder().encode(frame('reasoning_delta', { delta: '推理XYZ' }))
    )
    const panelButton = await screen.findByRole('button', { name: /执行过程/ })
    await waitFor(() => expect(panelButton).toHaveAttribute('aria-expanded', 'true'))
    expect(await screen.findByText('推理XYZ')).toBeInTheDocument()

    controller!.enqueue(
      new TextEncoder().encode(
        frame('text_delta', { delta: '最终报告' }) +
          frame('finish', { reason: 'stop' })
      )
    )
    controller!.close()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /执行过程/ })).toHaveAttribute(
        'aria-expanded',
        'false'
      )
    )
    expect(await screen.findByText('最终报告')).toBeInTheDocument()
    expect(screen.queryByText('推理XYZ')).not.toBeInTheDocument()
  })

  it('助手 markdown 渲染 GFM 表格与自动链接，链接在新窗口打开', async () => {
    const user = userEvent.setup({ delay: null })
    const markdown = [
      '| 名 | 值 |',
      '| --- | --- |',
      '| 甲 | 乙 |',
      '',
      '访问 https://example.com/path 或 [官网](https://example.org/home)',
    ].join('\n')
    fetchMock(() =>
      streamOf(
        frame('text_delta', { delta: markdown }) +
          frame('finish', { reason: 'stop' })
      )
    )
    renderWithClient({ client: client(), children: <ChatPage /> })
    await chooseModel(user)
    await user.type(screen.getByLabelText('输入消息'), '给我表格')
    await user.click(screen.getByRole('button', { name: '发送' }))

    expect(await screen.findByRole('cell', { name: '甲' })).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '乙' })).toBeInTheDocument()
    const autoLink = screen.getByRole('link', { name: 'https://example.com/path' })
    expect(autoLink).toHaveAttribute('href', 'https://example.com/path')
    expect(autoLink).toHaveAttribute('target', '_blank')
    expect(autoLink).toHaveAttribute('rel', expect.stringContaining('noopener'))
    const manualLink = screen.getByRole('link', { name: '官网' })
    expect(manualLink).toHaveAttribute('href', 'https://example.org/home')
    expect(manualLink).toHaveAttribute('target', '_blank')
    expect(manualLink).toHaveAttribute('rel', expect.stringContaining('noopener'))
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

describe('首次进入聊天页定会话', () => {
  function entryFixture() {
    return {
      list: { sessions: [sessionSummary('chat-b', '会话二'), sessionSummary('chat-a', '会话一')] },
      details: {
        'chat-a': sessionDetail('chat-a', [
          { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
          { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
        ]),
        'chat-b': sessionDetail('chat-b', [
          { role: 'user', content: [{ type: 'text', text: '二的问题' }] },
          { role: 'assistant', content: [{ type: 'text', text: '二的回复' }] },
        ]),
      },
    }
  }

  function detailGets(gets: { url: string }[]) {
    return gets.filter((get) => get.url.startsWith('/admin/chat/sessions/')).map((g) => g.url)
  }

  it('无 localStorage 且有历史会话时进列表第一个（最后使用），发送复用该 id 不生成新会话', async () => {
    const user = userEvent.setup({ delay: null })
    const { calls, gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      entryFixture()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '会话二' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('一的回复')).not.toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-b')
    expect(detailGets(gets)).toContain('/admin/chat/sessions/chat-b')
    expect(detailGets(gets)).not.toContain('/admin/chat/sessions/chat-a')
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()

    await user.type(screen.getByLabelText('输入消息'), '继续说')
    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body.sessionId).toBe('chat-b')
  })

  it('localStorage 里是有效会话时恢复它而不是列表第一个', async () => {
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-a')
    const { gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      entryFixture()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByText('一的回复')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '会话一' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('二的回复')).not.toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-a')
    expect(detailGets(gets)).toEqual(['/admin/chat/sessions/chat-a'])
  })

  it('localStorage 是已失效 id（不在列表）时静默回退列表第一个且不显示错误', async () => {
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-gone')
    const { gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      entryFixture()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '会话二' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()
    expect(screen.queryByText('chat session not found')).not.toBeInTheDocument()
    expect(screen.queryByText('会话不存在')).not.toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-b')
    expect(detailGets(gets)).not.toContain('/admin/chat/sessions/chat-gone')
  })

  it('记住的会话在列表里但详情 404 时静默回退到下一个有效会话', async () => {
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-x')
    const fixture = entryFixture()
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })), {
      list: { sessions: [sessionSummary('chat-x', '已归档会话'), ...fixture.list.sessions] },
      details: fixture.details,
    })
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '会话二' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()
    expect(screen.queryByText('会话不存在')).not.toBeInTheDocument()
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-b')
  })

  it('完全没有会话时进入新会话且不报错', async () => {
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(
      await screen.findByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()
    expect(screen.getByLabelText('输入消息')).toHaveValue('')
    const stored = globalThis.localStorage?.getItem('agentfacade.chat.sessionId')
    expect(stored).toMatch(/^chat-/)
  })

  it('记住的 id 已失效且列表为空时回退新会话且不报错', async () => {
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-gone')
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(
      await screen.findByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()
    const stored = globalThis.localStorage?.getItem('agentfacade.chat.sessionId')
    expect(stored).toMatch(/^chat-/)
    expect(stored).not.toBe('chat-gone')
  })

  it('带 prompt 进入时强制新空会话并预填，不拉旧会话详情、不进旧会话', async () => {
    const user = userEvent.setup({ delay: null })
    globalThis.localStorage?.setItem('agentfacade.chat.sessionId', 'chat-a')
    const { calls, gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      entryFixture()
    )
    renderWithClient({
      client: client(),
      children: <ChatPage prefillPrompt='帮我新增一个平台：' />,
    })

    expect(await screen.findByLabelText('输入消息')).toHaveValue('帮我新增一个平台：')
    expect(
      screen.getByRole('tab', { name: '未命名会话' })
    ).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByText('一的回复')).not.toBeInTheDocument()
    expect(screen.queryByText('二的回复')).not.toBeInTheDocument()
    expect(detailGets(gets)).toEqual([])
    expect(screen.queryByTestId('chat-session-error')).not.toBeInTheDocument()
    const stored = globalThis.localStorage?.getItem('agentfacade.chat.sessionId')
    expect(stored).toMatch(/^chat-/)
    expect(stored).not.toBe('chat-a')

    await chooseModel(user)
    await user.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body.sessionId).toBe(stored)
    expect(calls[0].body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '帮我新增一个平台：' }] },
    ])
  })

  it('初始化确认前不写 localStorage，确认选中的会话后才持久化', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })), {
      ...entryFixture(),
      listGate: gate,
    })
    renderWithClient({ client: client(), children: <ChatPage /> })

    expect(await screen.findByRole('heading', { name: '聊天' })).toBeInTheDocument()
    // 列表还没回来：不能把尚未确认的临时 id 写进 localStorage。
    expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBeNull()

    release()
    expect(await screen.findByText('二的回复')).toBeInTheDocument()
    await waitFor(() =>
      expect(globalThis.localStorage?.getItem('agentfacade.chat.sessionId')).toBe('chat-b')
    )
  })
})

describe('会话重命名与恢复', () => {
  function twoSessions() {
    return {
      list: { sessions: [sessionSummary('chat-b', '会话二'), sessionSummary('chat-a', '会话一')] },
      details: {
        'chat-a': sessionDetail('chat-a', [
          { role: 'user', content: [{ type: 'text', text: '一的问题' }] },
          { role: 'assistant', content: [{ type: 'text', text: '一的回复' }] },
        ]),
        'chat-b': sessionDetail('chat-b', [
          { role: 'user', content: [{ type: 'text', text: '二的问题' }] },
          { role: 'assistant', content: [{ type: 'text', text: '二的回复' }] },
        ]),
      },
    }
  }

  it('标签内编辑按钮重命名：不触发切换，保存后标签与请求体都是新标题', async () => {
    const user = userEvent.setup({ delay: null })
    const { gets, renames } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      twoSessions()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    // 首次进入自动进列表第一个（会话二）；点编辑按钮只进编辑态：
    // 不再拉详情、不切会话（仍停留在会话二）。
    await screen.findByText('二的回复')
    const detailGetsBefore = gets.filter((get) =>
      get.url.startsWith('/admin/chat/sessions/')
    ).length
    const editButtons = await screen.findAllByRole('button', { name: '重命名会话' })
    await user.click(editButtons[0])
    const input = await screen.findByLabelText('会话标题')
    expect(input).toHaveValue('会话二')
    expect(
      gets.filter((get) => get.url.startsWith('/admin/chat/sessions/')).length
    ).toBe(detailGetsBefore)
    expect(screen.getByRole('tab', { name: '会话一' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByText('二的回复')).toBeInTheDocument()
    await user.clear(input)
    await user.type(input, '新名字')
    await user.keyboard('{Enter}')

    await waitFor(() => expect(screen.getByRole('tab', { name: '新名字' })).toBeInTheDocument())
    expect(renames).toHaveLength(1)
    expect(renames[0].url).toBe('/admin/chat/sessions/chat-b/rename')
    expect(renames[0].init?.method).toBe('POST')
    expect(JSON.parse(String(renames[0].init?.body))).toEqual({ title: '新名字' })
    // 重命名没有顺带切换会话：仍停留在会话二（已改名），消息不变。
    expect(screen.getByRole('tab', { name: '新名字' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('二的回复')).toBeInTheDocument()
  })

  it('双击标签进入重命名编辑态，取消不发请求', async () => {
    const user = userEvent.setup({ delay: null })
    const { renames } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      twoSessions()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    await user.dblClick(await screen.findByRole('tab', { name: '会话一' }))
    const input = await screen.findByLabelText('会话标题')
    expect(input).toHaveValue('会话一')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByLabelText('会话标题')).not.toBeInTheDocument())
    expect(renames).toHaveLength(0)
    expect(screen.getByRole('tab', { name: '会话一' })).toBeInTheDocument()
  })

  it('空标题保存被拦下并提示，不发重命名请求', async () => {
    const user = userEvent.setup({ delay: null })
    const { renames } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      twoSessions()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    const editButtons = await screen.findAllByRole('button', { name: '重命名会话' })
    await user.click(editButtons[0])
    const input = await screen.findByLabelText('会话标题')
    await user.clear(input)
    await user.keyboard('{Enter}')
    expect(await screen.findByTestId('chat-session-error')).toHaveTextContent('标题不能为空')
    expect(renames).toHaveLength(0)
    expect(screen.getByLabelText('会话标题')).toBeInTheDocument()
  })

  it('resume 按钮打开历史列表，点一条恢复该会话', async () => {
    const user = userEvent.setup({ delay: null })
    const { gets } = fetchMock(
      () => streamOf(frame('finish', { reason: 'stop' })),
      twoSessions()
    )
    renderWithClient({ client: client(), children: <ChatPage /> })

    await user.click(await screen.findByRole('button', { name: '恢复会话' }))
    const dialog = await screen.findByRole('dialog', { name: '历史会话' })
    expect(within(dialog).getByText('会话一')).toBeInTheDocument()
    expect(within(dialog).getByText('会话二')).toBeInTheDocument()
    // 列表条目带更新时间（夹具 updatedAt 是 ISO 字符串）。
    expect(within(dialog).getAllByText(/2026/)).toHaveLength(2)

    await user.click(within(dialog).getByRole('button', { name: /会话一/ }))
    expect(await screen.findByText('一的回复')).toBeInTheDocument()
    expect(gets.some((get) => get.url === '/admin/chat/sessions/chat-a')).toBe(true)
    expect(screen.queryByRole('dialog', { name: '历史会话' })).not.toBeInTheDocument()
    expect(
      screen.getByRole('tab', { name: '会话一' })
    ).toHaveAttribute('aria-selected', 'true')
  })

  it('resume 无历史时显示空态', async () => {
    const user = userEvent.setup({ delay: null })
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    renderWithClient({ client: client(), children: <ChatPage /> })

    await user.click(await screen.findByRole('button', { name: '恢复会话' }))
    const dialog = await screen.findByRole('dialog', { name: '历史会话' })
    expect(within(dialog).getByText('还没有历史会话')).toBeInTheDocument()
  })
})

describe('postChatSessionRename', () => {
  it('POST 到会话 rename 路径并编码 id、带标题正文，失败时抛 ChatHttpError', async () => {
    const okFetch = vi.fn(async () =>
      jsonResponse({ ok: true, id: 'chat a/b', title: '新标题' })
    )
    const result = await postChatSessionRename(
      'chat a/b',
      '新标题',
      okFetch as unknown as typeof fetch
    )
    const [url, init] = okFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/admin/chat/sessions/chat%20a%2Fb/rename')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ title: '新标题' })
    expect(result).toEqual({ ok: true, id: 'chat a/b', title: '新标题' })

    const failFetch = vi.fn(async () => jsonResponse({ message: '标题不能为空' }, 400))
    await expect(
      postChatSessionRename('chat-x', '', failFetch as unknown as typeof fetch)
    ).rejects.toMatchObject({ status: 400, message: '标题不能为空' })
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

describe('postChatSessionClose', () => {
  it('POST 到会话 close 路径并编码 id，失败时抛 ChatHttpError', async () => {
    const okFetch = vi.fn(async () => jsonResponse({ ok: true }))
    await postChatSessionClose('chat a/b', okFetch as unknown as typeof fetch)
    const [url, init] = okFetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/admin/chat/sessions/chat%20a%2Fb/close')
    expect(init.method).toBe('POST')

    const failFetch = vi.fn(async () => jsonResponse({ message: '会话不存在' }, 404))
    await expect(
      postChatSessionClose('chat-x', failFetch as unknown as typeof fetch)
    ).rejects.toThrowError(ChatHttpError)
    await expect(
      postChatSessionClose('chat-x', failFetch as unknown as typeof fetch)
    ).rejects.toMatchObject({ status: 404, message: '会话不存在' })
  })
})

describe('聊天窗口布局与高度调整', () => {
  const HEIGHT_KEY = 'agentfacade.chat.windowHeight'

  function renderLayout() {
    fetchMock(() => streamOf(frame('finish', { reason: 'stop' })))
    return renderWithClient({ client: client(), children: <ChatPage /> })
  }

  function mockRectHeight(height: number) {
    return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          x: 0,
          y: 0,
          width: 800,
          height,
          top: 0,
          right: 800,
          bottom: height,
          left: 0,
          toJSON: () => ({}),
        }) as DOMRect
    )
  }

  it('会话栏 sticky 吸附、聊天窗口默认固定高度且消息区内部滚动', async () => {
    renderLayout()
    const bar = await screen.findByTestId('chat-session-bar')
    expect(bar.className).toContain('sticky')
    expect(bar.className).toContain('top-16')
    expect(bar.className).toContain('z-30')
    expect(bar.className).toContain('bg-background')
    // 会话标签与操作都还在吸附条里
    expect(within(bar).getByRole('button', { name: '新对话' })).toBeInTheDocument()
    expect(within(bar).getByRole('button', { name: '恢复会话' })).toBeInTheDocument()

    const win = screen.getByTestId('chat-window')
    expect(win.className).toContain('h-[clamp(20rem,60vh,44rem)]')
    expect(win.className).toContain('overflow-hidden')
    expect(win.style.height).toBe('')
    const viewport = win.querySelector('.overflow-y-auto')
    expect(viewport).not.toBeNull()
    expect(viewport?.className).toContain('min-h-0')
    expect(viewport?.className).toContain('flex-1')

    const handle = screen.getByTestId('chat-window-resize-handle')
    expect(handle).toHaveAttribute('aria-label', '拖动调整聊天窗口高度')
    expect(handle.className).toContain('cursor-ns-resize')
    expect(win).toContainElement(handle)
    expect(handle.parentElement).toBe(win)
    // 手柄贴住聊天窗口右下角边框，与卡片圆角对齐，不悬浮在输入区里
    expect(handle.className).toContain('right-0')
    expect(handle.className).toContain('bottom-0')
    expect(handle.className).toContain('rounded-br-xl')
    expect(handle.className).toContain('border-t')
    expect(handle.className).toContain('border-l')
  })

  it('向下拖动加高、向上拖动减矮，松开后停拖并持久化', async () => {
    mockRectHeight(600)
    const rendered = renderLayout()
    const win = await screen.findByTestId('chat-window')
    const handle = screen.getByTestId('chat-window-resize-handle')

    fireEvent.pointerDown(handle, { clientY: 500, pointerId: 1, pointerType: 'mouse', button: 0 })
    // 向下拖 100px：高度增加
    fireEvent.pointerMove(window, { clientY: 600, pointerId: 1 })
    expect(win.style.height).toBe('700px')
    expect(globalThis.localStorage?.getItem(HEIGHT_KEY)).toBe('700')
    // 同一次拖拽向上移到比起点高 100px：高度减小到 500
    fireEvent.pointerMove(window, { clientY: 400, pointerId: 1 })
    expect(win.style.height).toBe('500px')
    expect(globalThis.localStorage?.getItem(HEIGHT_KEY)).toBe('500')

    fireEvent.pointerUp(window, { clientY: 400, pointerId: 1 })
    fireEvent.pointerMove(window, { clientY: 300, pointerId: 1 })
    expect(win.style.height).toBe('500px')

    // 重挂载后持久化的高度恢复为内联样式
    rendered.unmount()
    renderLayout()
    expect(await screen.findByTestId('chat-window')).toHaveStyle({ height: '500px' })
  })

  it('键盘下箭头加高、上箭头减矮并持久化', async () => {
    globalThis.localStorage?.setItem(HEIGHT_KEY, '600')
    renderLayout()
    const win = await screen.findByTestId('chat-window')
    expect(win.style.height).toBe('600px')
    const handle = screen.getByTestId('chat-window-resize-handle')
    handle.focus()
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(win.style.height).toBe('632px')
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(win.style.height).toBe('568px')
    expect(globalThis.localStorage?.getItem(HEIGHT_KEY)).toBe('568')
  })

  it('存储了非数字高度时回落默认 clamp 高度且不写内联高度', async () => {
    globalThis.localStorage?.setItem(HEIGHT_KEY, 'not-a-number')
    renderLayout()
    const win = await screen.findByTestId('chat-window')
    expect(win.style.height).toBe('')
    expect(win.className).toContain('h-[clamp(20rem,60vh,44rem)]')
  })

  it('缩到下限时不小于 320px', async () => {
    globalThis.localStorage?.setItem(HEIGHT_KEY, '340')
    renderLayout()
    const win = await screen.findByTestId('chat-window')
    fireEvent.keyDown(screen.getByTestId('chat-window-resize-handle'), { key: 'ArrowUp' })
    expect(win.style.height).toBe('320px')
    fireEvent.keyDown(screen.getByTestId('chat-window-resize-handle'), { key: 'ArrowUp' })
    expect(win.style.height).toBe('320px')
    expect(globalThis.localStorage?.getItem(HEIGHT_KEY)).toBe('320')
  })

  it('关闭会话按钮紧跟会话标签右侧，不靠右对齐', async () => {
    renderLayout()
    const bar = await screen.findByTestId('chat-session-bar')
    const row = bar.firstElementChild
    const tablist = within(bar).getByRole('tablist')
    const close = within(bar).getByRole('button', { name: '关闭当前会话' })
    const newSession = within(bar).getByRole('button', { name: '新对话' })
    const resume = within(bar).getByRole('button', { name: '恢复会话' })

    expect(row).toContainElement(tablist)
    expect(tablist.nextElementSibling).toBe(close)
    expect(close.nextElementSibling).toBe(newSession)
    expect(newSession.nextElementSibling).toBe(resume)
    expect(close.className).not.toContain('ml-auto')
  })
})
