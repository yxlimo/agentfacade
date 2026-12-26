/**
 * 会话 id 太长时只留头尾，中间用 *** 表示省略。
 */
export function abbreviateSessionId(sessionId?: string | null): string {
  const id = sessionId?.trim() ?? ''
  if (!id) return ''
  if (id.length <= 12) return id
  return `${id.slice(0, 6)}***${id.slice(-6)}`
}

/**
 * 会话显示标签：后端给的会话名优先；缺名时显示「未命名会话 + 头尾省略的 id」。
 */
export function sessionLabel(
  sessionId?: string | null,
  name?: string | null,
  untitled = '未命名会话'
): string {
  const trimmedName = name?.trim() ?? ''
  if (trimmedName) return trimmedName
  const shortId = abbreviateSessionId(sessionId)
  return shortId ? `${untitled} ${shortId}` : untitled
}

/**
 * 缓存保持列表的会话主标题：后端 title 优先；title 为空或就等于 sessionId
 * （后端没解析出名字时的回退）时显示「未命名会话 + 头尾省略的 id」。
 */
export function sessionTitleLabel(
  sessionId: string,
  title: string,
  untitled: string
): string {
  const trimmedTitle = title.trim()
  if (trimmedTitle && trimmedTitle !== sessionId.trim()) return trimmedTitle
  const shortId = abbreviateSessionId(sessionId)
  return shortId ? `${untitled} ${shortId}` : untitled
}

const SESSION_ID_LIKE =
  /^(?:ses[_-].*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * 聚合卡片里的桶 key 通常是名字/role；只有看起来是未命名会话 id 时才改写成
 * 「未命名会话 + 头尾省略的 id」，避免把平台、模型、主路由的 key 也套上会话标签。
 */
export function sessionBucketLabel(
  key: string,
  untitled = '未命名会话'
): string {
  const trimmed = key.trim()
  if (!trimmed || trimmed === '未知' || !SESSION_ID_LIKE.test(trimmed)) {
    return key
  }
  return sessionLabel(trimmed, undefined, untitled)
}
