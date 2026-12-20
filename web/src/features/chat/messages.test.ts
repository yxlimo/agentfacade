import { describe, expect, it } from 'vitest'
import { fromThreadMessageLike } from '@assistant-ui/react'
import { toWireMessages, wireMessagesToThread } from './messages'
import type { ChatWireMessage } from './types'

describe('线程与线格式互转', () => {
  it('历史里的文本、推理与工具调用都保留', () => {
    const assistant = fromThreadMessageLike(
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '想' },
          { type: 'text', text: '答' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'echo',
            args: { q: 'x' },
            argsText: '{"q":"x"}',
            result: 'pong',
            isError: true,
          },
        ],
      },
      'a1',
      { type: 'complete', reason: 'stop' }
    )
    expect(toWireMessages([assistant])).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '想' },
          { type: 'text', text: '答' },
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'echo',
            args: { q: 'x' },
            result: 'pong',
            isError: true,
          },
        ],
      },
    ])
  })

  it('压缩返回的摘要与尾部替换成线程消息', () => {
    const wire: ChatWireMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '摘要' }] },
      { role: 'assistant', content: [{ type: 'text', text: '尾部' }] },
    ]
    const thread = wireMessagesToThread(wire)
    expect(thread).toHaveLength(2)
    expect(thread[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: '摘要' }],
    })
    expect(thread[1]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: '尾部' }],
    })
  })

  it('独立的 tool-result 接回同 id 的 tool-call', () => {
    const wire: ChatWireMessage[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'c1',
            toolName: 'echo',
            args: { q: 'x' },
          },
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'echo',
            result: 'pong',
          },
        ],
      },
    ]
    const thread = wireMessagesToThread(wire)
    const parts = thread[0].content as unknown as {
      type: string
      result?: unknown
    }[]
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: 'tool-call', result: 'pong' })
  })
})
