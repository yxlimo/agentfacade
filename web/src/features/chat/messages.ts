import type {
  ThreadAssistantMessagePart,
  ThreadMessage,
  ThreadMessageLike,
} from '@assistant-ui/react'
import type {
  ChatToolCallPart,
  ChatToolResultPart,
  ChatWireMessage,
  ChatWirePart,
  JsonValue,
} from './types'

export function jsonArgs(args: unknown): Record<string, JsonValue> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, JsonValue>
  }
  return {}
}

function textOfWirePart(part: ChatWirePart): string {
  if (part.type === 'text') return part.text
  if (part.type === 'reasoning') return part.text
  if (part.type === 'tool-result') {
    if (typeof part.text === 'string') return part.text
    if (typeof part.result === 'string') return part.result
    if (part.result !== undefined) return JSON.stringify(part.result)
  }
  return ''
}

/** 取消/断流后没有结果的 tool-call，重发时合成一条失败结果，避免上游 400。 */
export const CANCELLED_TOOL_RESULT = '执行被取消或未返回结果'

/** 把面板线程转成网关认识的历史。工具调用带着结果与失败标记一起重发。 */
export function toWireMessages(
  messages: readonly ThreadMessage[]
): ChatWireMessage[] {
  const out: ChatWireMessage[] = []
  for (const message of messages) {
    const content: ChatWirePart[] = []
    if (message.role === 'user' || message.role === 'system') {
      for (const part of message.content) {
        if (part.type === 'text' && part.text !== '') {
          content.push({ type: 'text', text: part.text })
        }
      }
      if (content.length > 0) out.push({ role: message.role, content })
      continue
    }
    for (const part of message.content) {
      if (part.type === 'text') {
        if (part.text !== '') content.push({ type: 'text', text: part.text })
        continue
      }
      if (part.type === 'reasoning') {
        if (part.text !== '') {
          content.push({ type: 'reasoning', text: part.text })
        }
        continue
      }
      if (part.type === 'tool-call') {
        const missing = part.result === undefined
        content.push({
          type: 'tool-call',
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          args: part.args,
          result: missing ? CANCELLED_TOOL_RESULT : part.result,
          ...(missing || part.isError ? { isError: true } : {}),
        })
      }
    }
    if (content.length > 0) out.push({ role: 'assistant', content })
  }
  return out
}

/**
 * 压缩端点返回的 messages 是完整替换序列：首条是摘要（user），后面是保留
 * 的尾部。这里转回面板线程的形态。独立的 tool-result 接回它对应的
 * tool-call；接不上就单独成卡，不丢结果。
 */
export function wireMessagesToThread(
  messages: readonly ChatWireMessage[],
  idPrefix = 'compact'
): ThreadMessageLike[] {
  return messages.map((message, index) => {
    const role =
      message.role === 'tool'
        ? 'assistant'
        : message.role === 'system'
          ? 'system'
          : message.role === 'assistant'
            ? 'assistant'
            : 'user'
    const parts: ThreadAssistantMessagePart[] = []
    if (role === 'user' || role === 'system') {
      for (const part of message.content) {
        const text = textOfWirePart(part)
        if (text !== '') parts.push({ type: 'text', text })
      }
      return {
        id: `${idPrefix}-${index}`,
        role,
        content: parts as ThreadMessageLike['content'],
      }
    }
    for (const part of message.content) {
      if (part.type === 'text') {
        parts.push({ type: 'text', text: part.text })
        continue
      }
      if (part.type === 'reasoning') {
        parts.push({ type: 'reasoning', text: part.text })
        continue
      }
      if (part.type === 'tool-call') {
        parts.push(toolCallPart(part))
        continue
      }
      const resultPart = part as ChatToolResultPart
      const existingIndex = parts.findIndex(
        (candidate) =>
          candidate.type === 'tool-call' &&
          candidate.toolCallId === resultPart.toolCallId
      )
      if (existingIndex >= 0) {
        const existing = parts[existingIndex]
        if (existing.type === 'tool-call') {
          parts[existingIndex] = {
            ...existing,
            result:
              existing.result === undefined
                ? resultOf(resultPart)
                : existing.result,
            isError: existing.isError || Boolean(resultPart.isError),
          }
        }
        continue
      }
      parts.push({
        type: 'tool-call',
        toolCallId: resultPart.toolCallId,
        toolName: resultPart.toolName,
        args: {},
        argsText: '{}',
        result: resultOf(resultPart),
        isError: resultPart.isError,
      })
    }
    return { id: `${idPrefix}-${index}`, role, content: parts }
  })
}

function toolCallPart(part: ChatToolCallPart): ThreadAssistantMessagePart {
  return {
    type: 'tool-call',
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    args: jsonArgs(part.args),
    argsText: JSON.stringify(part.args ?? {}),
    ...(part.result !== undefined ? { result: part.result } : {}),
    ...(part.isError ? { isError: true } : {}),
  }
}

function resultOf(part: ChatToolResultPart): unknown {
  if (part.result !== undefined) return part.result
  if (typeof part.text === 'string') return part.text
  return ''
}

/** 粗略估算上下文长度，只用来提示能不能压缩。 */
export function estimateContextChars(messages: readonly ThreadMessage[]): number {
  let total = 0
  for (const message of messages) {
    if (message.role === 'user' || message.role === 'system') {
      for (const part of message.content) {
        if (part.type === 'text') total += part.text.length
      }
      continue
    }
    if (message.role !== 'assistant') continue
    for (const part of message.content) {
      if (part.type === 'text' || part.type === 'reasoning') {
        total += part.text.length
      } else if (part.type === 'tool-call') {
        total += part.argsText.length
        if (part.result !== undefined) {
          total += String(
            typeof part.result === 'string'
              ? part.result
              : JSON.stringify(part.result)
          ).length
        }
      }
    }
  }
  return total
}
