/**
 * 内置 Agent 聊天的线格式。
 *
 * 这一层是网关 REST 契约的镜像（POST /admin/chat/*）：面板按这里收发，
 * 不自己发明字段。角色的取值由后端定，面板只转写。
 */

export type ChatRole = 'user' | 'assistant' | 'system' | 'tool'

export type ChatTextPart = { type: 'text'; text: string }
export type ChatReasoningPart = { type: 'reasoning'; text: string }
export type ChatToolCallPart = {
  type: 'tool-call'
  toolCallId: string
  toolName: string
  args?: unknown
  result?: unknown
  isError?: boolean
}
export type ChatToolResultPart = {
  type: 'tool-result'
  toolCallId: string
  toolName: string
  text?: string
  result?: unknown
  isError?: boolean
}

export type ChatWirePart =
  | ChatTextPart
  | ChatReasoningPart
  | ChatToolCallPart
  | ChatToolResultPart

export type ChatWireMessage = {
  role: ChatRole
  content: ChatWirePart[]
}

export type ChatStreamRequest = {
  sessionId?: string
  model: string
  messages: ChatWireMessage[]
  maxSteps?: number
  /** 思考档位；空/不传时由模型默认决定。选项来自该模型的 effortOptions。 */
  effort?: string
}

export type ChatSessionSummary = {
  id: string
  title: string
  model: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

export type ChatSessionsResponse = {
  sessions: ChatSessionSummary[]
}

export type ChatSessionDetail = {
  version: number
  id: string
  title?: string
  model: string
  createdAt: number
  updatedAt: number
  messages: ChatWireMessage[]
}

export type ChatSessionRenameResponse = {
  ok: boolean
  id: string
  title: string
}
export type ChatUsage = {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}

export type ChatFinish = { reason: string; usage?: ChatUsage }

/** SSE 帧里的 data 部分，按 event 名分派。 */
export type ChatStreamEvent =
  | { event: 'start'; data: { sessionId?: string; runId: string; model: string } }
  | { event: 'text_delta'; data: { delta: string } }
  | { event: 'reasoning_delta'; data: { delta: string } }
  | { event: 'tool_call'; data: { toolCallId: string; toolName: string; args?: unknown } }
  | {
      event: 'tool_result'
      data: {
        toolCallId: string
        toolName: string
        result?: unknown
        isError?: boolean
        text?: string
      }
    }
  | { event: 'step'; data: { index: number } }
  | { event: 'finish'; data: ChatFinish }
  | { event: 'error'; data: { type: string; message: string } }

export type ChatCompactRequest = {
  sessionId?: string
  model: string
  summaryModel?: string
  messages: ChatWireMessage[]
}

export type ChatCompactResponse = {
  sessionId?: string
  summary: string
  messages: ChatWireMessage[]
  usage?: ChatUsage
}


/** 网关契约里 args / result 的 JSON 值。 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }
