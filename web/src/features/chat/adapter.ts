import type {
  ChatModelAdapter,
  ThreadAssistantMessagePart,
} from '@assistant-ui/react'
import { ChatHttpError, postChatStream, readSseFrames } from './api'
import { jsonArgs, toWireMessages } from './messages'
import type { ChatFinish, ChatStreamEvent } from './types'

export type ChatAdapterOptions = {
  /** 当前选中的模型 id；每次 run 现读，切换模型不用重建 runtime。 */
  model: () => string
  /** 聊天会话 id：同一次面板会话内复用，网关用来落盘聊天记录。 */
  sessionId?: () => string
  /** 当前思考档位；返回空字符串时不传 effort，走模型默认。 */
  effort?: () => string
  fetchImpl?: typeof fetch
  maxSteps?: number
  onError?: (message: string) => void
  onFinish?: (finish: ChatFinish) => void
}

function errorMessageOf(error: unknown): string {
  if (error instanceof ChatHttpError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

function parseEvent(frame: { event: string; data: string }): ChatStreamEvent | null {
  try {
    const data: unknown = JSON.parse(frame.data)
    if (!data || typeof data !== 'object') return null
    return { event: frame.event, data } as ChatStreamEvent
  } catch {
    return null
  }
}

function appendText(
  content: ThreadAssistantMessagePart[],
  type: 'text' | 'reasoning',
  delta: string
): void {
  const last = content[content.length - 1]
  if (last && last.type === type) {
    content[content.length - 1] = { type, text: last.text + delta }
    return
  }
  content.push({ type, text: delta })
}

function applyToolResult(
  content: ThreadAssistantMessagePart[],
  event: Extract<ChatStreamEvent, { event: 'tool_result' }>
): void {
  const { toolCallId, toolName, result, isError } = event.data
  const index = content.findIndex(
    (part) => part.type === 'tool-call' && part.toolCallId === toolCallId
  )
  if (index >= 0) {
    const part = content[index]
    if (part.type === 'tool-call') {
      content[index] = {
        ...part,
        result,
        isError: isError ?? false,
      }
    }
    return
  }
  // 结果先到、调用还没到（或调用被漏掉）：仍然把结果做成可看的工具卡，
  // 不把它吞掉。
  content.push({
    type: 'tool-call',
    toolCallId,
    toolName,
    args: {},
    argsText: '{}',
    result,
    isError: isError ?? false,
  })
}

/**
 * assistant-ui LocalRuntime 用的模型适配器：把面板线程发到网关，按 SSE
 * 帧累计出一条 assistant 消息。每次 yield 都是当前累计内容的快照，
 * 所以文本、推理和工具卡边收边渲染。
 */
export function createChatModelAdapter(
  options: ChatAdapterOptions
): ChatModelAdapter {
  return {
    async *run(runOptions) {
      const model = options.model()
      const content: ThreadAssistantMessagePart[] = []
      if (!model) {
        const message = '未选择模型'
        options.onError?.(message)
        yield {
          content,
          status: {
            type: 'incomplete',
            reason: 'error',
            error: { type: 'no_model', message },
          },
        }
        return
      }

      let response: Response
      try {
        response = await postChatStream(
          {
            model,
            sessionId: options.sessionId?.(),
            messages: toWireMessages(runOptions.messages),
            maxSteps: options.maxSteps ?? 8,
            ...(options.effort?.() ? { effort: options.effort() } : null),
          },
          options.fetchImpl,
          runOptions.abortSignal
        )
      } catch (error) {
        if (runOptions.abortSignal.aborted) {
          yield { content, status: { type: 'incomplete', reason: 'cancelled' } }
          return
        }
        const message = errorMessageOf(error)
        options.onError?.(message)
        yield {
          content,
          status: {
            type: 'incomplete',
            reason: 'error',
            error: { type: 'request_failed', message },
          },
        }
        return
      }

      let finished: ChatFinish | null = null
      try {
        for await (const frame of readSseFrames(response)) {
          const parsed = parseEvent(frame)
          if (!parsed) continue
          if (parsed.event === 'start' || parsed.event === 'step') {
            continue
          }
          if (parsed.event === 'text_delta') {
            appendText(content, 'text', parsed.data.delta)
            yield { content: [...content] }
            continue
          }
          if (parsed.event === 'reasoning_delta') {
            appendText(content, 'reasoning', parsed.data.delta)
            yield { content: [...content] }
            continue
          }
          if (parsed.event === 'tool_call') {
            content.push({
              type: 'tool-call',
              toolCallId: parsed.data.toolCallId,
              toolName: parsed.data.toolName,
              args: jsonArgs(parsed.data.args),
              argsText: JSON.stringify(parsed.data.args ?? {}),
            })
            yield { content: [...content] }
            continue
          }
          if (parsed.event === 'tool_result') {
            applyToolResult(content, parsed)
            yield { content: [...content] }
            continue
          }
          if (parsed.event === 'finish') {
            finished = parsed.data
            break
          }
          if (parsed.event === 'error') {
            options.onError?.(parsed.data.message)
            yield {
              content: [...content],
              status: {
                type: 'incomplete',
                reason: 'error',
                error: { type: parsed.data.type, message: parsed.data.message },
              },
            }
            return
          }
        }
      } catch (error) {
        if (runOptions.abortSignal.aborted) {
          yield { content: [...content], status: { type: 'incomplete', reason: 'cancelled' } }
          return
        }
        const message = errorMessageOf(error)
        options.onError?.(message)
        yield {
          content: [...content],
          status: {
            type: 'incomplete',
            reason: 'error',
            error: { type: 'stream_failed', message },
          },
        }
        return
      }

      if (finished) options.onFinish?.(finished)
      yield {
        content: [...content],
        status: { type: 'complete', reason: 'stop' },
      }
    },
  }
}
