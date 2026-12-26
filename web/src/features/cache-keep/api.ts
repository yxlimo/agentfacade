import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { getEffectiveToken } from '@/features/auth/token-store'
import { describeErrorText } from '@/lib/errors'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'

/** 面板与网关同源：开发时 vite 把接口前缀代理到网关（与 chat 的 fetch 同约定）。 */
const baseUrl = import.meta.env.VITE_ADMIN_API_BASE ?? ''

export type CacheKeepTimestamp = string | number | null | undefined

/** GET /admin/chat/cache-keep 里的一行会话。时刻字段后端给什么就收什么，页面再格式化。 */
export type CacheKeepSession = {
  sessionId: string
  title: string
  model: string
  updatedAt: CacheKeepTimestamp
  kept: boolean
  lastHeartbeatAt: CacheKeepTimestamp
  nextHeartbeatAt: CacheKeepTimestamp
  lastError: string | null | undefined
}
export type CacheKeepResponse = {
  sessions: CacheKeepSession[]
  /** 服务端会话总数；旧响应没给时退回当前页条数。 */
  total: number
  /** 服务端完整保持集合（可含当前页之外的会话）；旧响应按当前页 kept 推。 */
  keptSessionIds: string[]
}
export class CacheKeepHttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'CacheKeepHttpError'
    this.status = status
  }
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

function normalizeSessions(data: unknown): CacheKeepResponse {
  if (!data || typeof data !== 'object') {
    return { sessions: [], total: 0, keptSessionIds: [] }
  }
  const record = data as Record<string, unknown>
  const raw = record.sessions
  const sessions: CacheKeepSession[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const sessionId = typeof row.sessionId === 'string' ? row.sessionId : ''
      if (!sessionId) continue
      sessions.push({
        sessionId,
        title: typeof row.title === 'string' ? row.title : '',
        model: typeof row.model === 'string' ? row.model : '',
        updatedAt: (row.updatedAt as CacheKeepTimestamp) ?? null,
        kept: row.kept === true,
        lastHeartbeatAt: (row.lastHeartbeatAt as CacheKeepTimestamp) ?? null,
        nextHeartbeatAt: (row.nextHeartbeatAt as CacheKeepTimestamp) ?? null,
        lastError:
          typeof row.lastError === 'string' && row.lastError.trim()
            ? row.lastError
            : null,
      })
    }
  }
  const total =
    typeof record.total === 'number' && Number.isFinite(record.total)
      ? record.total
      : sessions.length
  const keptSessionIds = Array.isArray(record.keptSessionIds)
    ? record.keptSessionIds.filter(
        (id): id is string => typeof id === 'string' && id !== ''
      )
    : sessions.filter((s) => s.kept).map((s) => s.sessionId)
  return { sessions, total, keptSessionIds }
}

export const CACHE_KEEP_DEFAULT_PAGE_SIZE = 20

/** GET /admin/chat/cache-keep：一页会话与服务端完整保持集合。 */
export async function getCacheKeepSessions(
  input: { limit?: number; offset?: number } = {},
  fetchImpl: typeof fetch = fetch
): Promise<CacheKeepResponse> {
  const limit = input.limit ?? CACHE_KEEP_DEFAULT_PAGE_SIZE
  const offset = input.offset ?? 0
  const response = await fetchImpl(
    `${baseUrl}/admin/chat/cache-keep?limit=${limit}&offset=${offset}`,
    {
      method: 'GET',
      headers: authHeaders(),
    }
  )
  if (!response.ok) {
    throw new CacheKeepHttpError(response.status, await errorTextOf(response))
  }
  return normalizeSessions(await response.json())
}

/** POST /admin/chat/cache-keep：原子替换保持集合，返回替换后的同一份结构。 */
export async function postCacheKeepSessions(
  sessionIds: string[],
  fetchImpl: typeof fetch = fetch
): Promise<CacheKeepResponse> {
  const response = await fetchImpl(`${baseUrl}/admin/chat/cache-keep`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ sessionIds }),
  })
  if (!response.ok) {
    throw new CacheKeepHttpError(response.status, await errorTextOf(response))
  }
  return normalizeSessions(await response.json())
}

export function useCacheKeepSessions(input: {
  limit: number
  offset: number
}) {
  return useQuery({
    queryKey: queryKeys.cacheKeep.page(input.limit, input.offset),
    queryFn: () => getCacheKeepSessions(input),
  })
}

export function useSaveCacheKeepSessions(
  page: { limit: number; offset: number },
  onSaved?: (data: CacheKeepResponse) => void
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (sessionIds: string[]) => postCacheKeepSessions(sessionIds),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.cacheKeep.page(page.limit, page.offset), data)
      onSaved?.(data)
      toast.success(i18n.t('cacheKeep.saved'))
    },
    onError: (error) => {
      toast.error(
        `${i18n.t('cacheKeep.saveFailed')}：${describeErrorText(error, i18n.t)}`
      )
    },
  })
}
