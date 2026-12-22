import { getEffectiveToken } from '@/features/auth/token-store'
import type {
  ChatCompactRequest,
  ChatCompactResponse,
  ChatSessionDetail,
  ChatSessionRenameResponse,
  ChatSessionsResponse,
  ChatStreamRequest,
} from './types'
import { SseParser, type SseFrame } from './sse'

/** 面板与网关同源：开发时 vite 把接口前缀代理到网关（见 vite.config.ts）。 */
const baseUrl = import.meta.env.VITE_ADMIN_API_BASE ?? ''

export class ChatHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ChatHttpError'
    this.status = status
  }
}

function chatUrl(path: string): string {
  return `${baseUrl}${path}`
}

function authHeaders(): Headers {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  const token = getEffectiveToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  return headers
}

/** 错误响应先认 JSON 里的 message，再退回正文。 */
async function errorTextOf(response: Response): Promise<string> {
  const body = await response.text().catch(() => '')
  if (!body.trim()) return `HTTP ${response.status}`
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      if (typeof record.message === 'string' && record.message.trim()) {
        return record.message
      }
      const error = record.error
      if (typeof error === 'string' && error.trim()) return error
      if (error && typeof error === 'object') {
        const message = (error as Record<string, unknown>).message
        if (typeof message === 'string' && message.trim()) return message
      }
    }
  } catch {
    // 不是 JSON：正文本身就是错误文本。
  }
  return body
}

/** POST /admin/chat/stream，返回还没读的 SSE 响应。 */
export async function postChatStream(
  request: ChatStreamRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<Response> {
  const response = await fetchImpl(chatUrl('/admin/chat/stream'), {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(request),
    signal,
  })
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
  return response
}

/** POST /admin/chat/compact。 */
export async function postChatCompact(
  request: ChatCompactRequest,
  fetchImpl: typeof fetch = fetch
): Promise<ChatCompactResponse> {
  const response = await fetchImpl(chatUrl('/admin/chat/compact'), {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(request),
  })
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
  return (await response.json()) as ChatCompactResponse
}

/** GET /admin/chat/sessions：历史会话摘要，按 updatedAt 降序（服务端排序）。 */
export async function getChatSessions(
  fetchImpl: typeof fetch = fetch
): Promise<ChatSessionsResponse> {
  const response = await fetchImpl(chatUrl('/admin/chat/sessions'), {
    method: 'GET',
    headers: authHeaders(),
  })
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
  return (await response.json()) as ChatSessionsResponse
}

/** GET /admin/chat/sessions/{id}：单个会话的完整消息序列（与落盘一致）。 */
export async function getChatSession(
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<ChatSessionDetail> {
  const response = await fetchImpl(
    chatUrl(`/admin/chat/sessions/${encodeURIComponent(id)}`),
    {
      method: 'GET',
      headers: authHeaders(),
    }
  )
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
  return (await response.json()) as ChatSessionDetail
}

/** POST /admin/chat/sessions/{id}/close：把会话移入存档目录，不删除。 */
export async function postChatSessionClose(
  id: string,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const response = await fetchImpl(
    chatUrl(`/admin/chat/sessions/${encodeURIComponent(id)}/close`),
    {
      method: 'POST',
      headers: authHeaders(),
    }
  )
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
}
/** POST /admin/chat/sessions/{id}/rename：持久化会话标题，返回 ok/id/title。 */
export async function postChatSessionRename(
  id: string,
  title: string,
  fetchImpl: typeof fetch = fetch
): Promise<ChatSessionRenameResponse> {
  const response = await fetchImpl(
    chatUrl(`/admin/chat/sessions/${encodeURIComponent(id)}/rename`),
    {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ title }),
    }
  )
  if (!response.ok) {
    throw new ChatHttpError(response.status, await errorTextOf(response))
  }
  return (await response.json()) as ChatSessionRenameResponse
}


/** 逐帧读 SSE 响应体。跨 chunk 的拼帧交给 SseParser。 */
export async function* readSseFrames(
  response: Response
): AsyncGenerator<SseFrame, void, unknown> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      // TextDecoder 的 stream 模式让多字节字符也能跨 chunk。
      const frames = parser.push(decoder.decode(value, { stream: true }))
      for (const frame of frames) yield frame
    }
    const tail = parser.push(decoder.decode())
    for (const frame of tail) yield frame
    for (const frame of parser.flush()) yield frame
  } finally {
    reader.releaseLock()
  }
}
