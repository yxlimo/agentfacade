import { describe, expect, it, vi } from 'vitest'
import {
  fromThreadMessageLike,
  type ChatModelRunOptions,
  type ChatModelRunResult,
  type ThreadMessage,
} from '@assistant-ui/react'
import { createChatModelAdapter } from './adapter'
import { toWireMessages } from './messages'

function userMessage(text: string): ThreadMessage {
  return fromThreadMessageLike(
    { role: 'user', content: [{ type: 'text', text }] },
    `u-${text}`,
    { type: 'complete', reason: 'stop' }
  )
}

function runOptions(
  messages: ThreadMessage[],
  signal: AbortSignal
): ChatModelRunOptions {
  return {
    messages,
    runConfig: {},
    abortSignal: signal,
    context: {} as never,
    unstable_getMessage: () => messages[messages.length - 1],
  } as ChatModelRunOptions
}

function sseResponse(text: string): Response {
  const bytes = new TextEncoder().encode(text)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function collect(
  adapter: ReturnType<typeof createChatModelAdapter>,
  options: ChatModelRunOptions
): Promise<ChatModelRunResult[]> {
  const results: ChatModelRunResult[] = []
  const iterator = adapter.run(options) as AsyncGenerator<ChatModelRunResult>
  for await (const result of iterator) results.push(result)
  return results
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

describe('聊天模型适配器', () => {
  it('累计文本与推理，finish 后状态是完成', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        frame('start', { runId: 'r1', model: 'm' }) +
          frame('reasoning_delta', { delta: '想' }) +
          frame('text_delta', { delta: '你' }) +
          frame('text_delta', { delta: '好' }) +
          frame('finish', { reason: 'stop' })
      )
    )
    const adapter = createChatModelAdapter({
      model: () => 'm',
      fetchImpl,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('hi')], new AbortController().signal)
    )
    const last = results[results.length - 1]
    expect(last.status).toEqual({ type: 'complete', reason: 'stop' })
    expect(last.content).toEqual([
      { type: 'reasoning', text: '想' },
      { type: 'text', text: '你好' },
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('tool_call 与 tool_result 按 toolCallId 配成一张卡', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        frame('tool_call', {
          toolCallId: 'c1',
          toolName: 'echo',
          args: { q: 'hi' },
        }) +
          frame('tool_result', {
            toolCallId: 'c1',
            toolName: 'echo',
            result: 'pong',
            isError: false,
          }) +
          frame('finish', { reason: 'stop' })
      )
    )
    const adapter = createChatModelAdapter({
      model: () => 'm',
      fetchImpl,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('run echo')], new AbortController().signal)
    )
    const last = results[results.length - 1]
    expect(last.content).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'echo',
        args: { q: 'hi' },
        argsText: '{"q":"hi"}',
        result: 'pong',
        isError: false,
      },
    ])
  })

  it('工具失败标记落在对应卡上', async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse(
        frame('tool_call', {
          toolCallId: 'c1',
          toolName: 'failing',
          args: {},
        }) +
          frame('tool_result', {
            toolCallId: 'c1',
            toolName: 'failing',
            result: '权限不够',
            isError: true,
          }) +
          frame('finish', { reason: 'stop' })
      )
    )
    const adapter = createChatModelAdapter({ model: () => 'm', fetchImpl })
    const results = await collect(
      adapter,
      runOptions([userMessage('go')], new AbortController().signal)
    )
    const content = results[results.length - 1].content ?? []
    const card = content.find((part) => part.type === 'tool-call')
    expect(card).toMatchObject({ result: '权限不够', isError: true })
  })

  it('错误事件转成可重试的错误并通知页面', async () => {
    const onError = vi.fn()
    const fetchImpl = vi.fn(async () =>
      sseResponse(frame('error', { type: 'upstream', message: '上游拒绝' }))
    )
    const adapter = createChatModelAdapter({
      model: () => 'm',
      fetchImpl,
      onError,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('hi')], new AbortController().signal)
    )
    expect(onError).toHaveBeenCalledWith('上游拒绝')
    expect(results[results.length - 1].status).toEqual({
      type: 'incomplete',
      reason: 'error',
      error: { type: 'upstream', message: '上游拒绝' },
    })
  })

  it('流开始前的 HTTP 错误也变成错误状态', async () => {
    const onError = vi.fn()
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: '模型不存在' }), {
          status: 404,
        })
    )
    const adapter = createChatModelAdapter({
      model: () => 'm',
      fetchImpl,
      onError,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('hi')], new AbortController().signal)
    )
    expect(onError).toHaveBeenCalledWith('模型不存在')
    expect(results[results.length - 1].status).toMatchObject({
      type: 'incomplete',
      reason: 'error',
    })
  })

  it('abort 不发错误通知', async () => {
    const onError = vi.fn()
    const controller = new AbortController()
    controller.abort()
    const fetchImpl = vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError')
    })
    const adapter = createChatModelAdapter({
      model: () => 'm',
      fetchImpl,
      onError,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('hi')], controller.signal)
    )
    expect(onError).not.toHaveBeenCalled()
    expect(results[results.length - 1].status).toEqual({
      type: 'incomplete',
      reason: 'cancelled',
    })
  })

  it('请求体带模型与历史，工具调用带结果重发', async () => {
    let body: unknown = null
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body))
      return sseResponse(frame('finish', { reason: 'stop' }))
    })
    const messages = [
      userMessage('hi'),
      fromThreadMessageLike(
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'call' },
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'echo',
              args: { q: 'x' },
              argsText: '{"q":"x"}',
              result: 'pong',
            },
          ],
        },
        'a1',
        { type: 'complete', reason: 'stop' }
      ),
    ]
    const adapter = createChatModelAdapter({ model: () => 'qwen', fetchImpl })
    await collect(adapter, runOptions(messages, new AbortController().signal))
    expect(body).toMatchObject({ model: 'qwen', maxSteps: 8 })
    expect(toWireMessages(messages)[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'call' },
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'echo',
          args: { q: 'x' },
          result: 'pong',
        },
      ],
    })
  })

  it('没选模型就不发请求', async () => {
    const onError = vi.fn()
    const fetchImpl = vi.fn()
    const adapter = createChatModelAdapter({
      model: () => '',
      fetchImpl,
      onError,
    })
    const results = await collect(
      adapter,
      runOptions([userMessage('hi')], new AbortController().signal)
    )
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalled()
    expect(results[results.length - 1].status).toMatchObject({
      type: 'incomplete',
      reason: 'error',
    })
  })

})
