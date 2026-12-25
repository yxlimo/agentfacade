/**
 * 会话显示标签：后端给的会话名优先，缺名（空或只有空白）时才回退 session id，
 * 两者都没有时给占位符。id 只在缺名时当主显示，调用方把完整 id 放 title 里作次要信息。
 */
export function sessionLabel(
  sessionId?: string | null,
  name?: string | null
): string {
  const trimmedName = name?.trim() ?? ''
  if (trimmedName) return trimmedName
  const trimmedId = sessionId?.trim() ?? ''
  if (trimmedId) return trimmedId
  return '—'
}

/**
 * 缓存保持列表的会话主标题：后端 title 优先；title 为空或就等于 sessionId
 * （后端没解析出名字时的回退）时用调用方给的「未命名」文案，不把 id 摆成主标题。
 */
export function sessionTitleLabel(
  sessionId: string,
  title: string,
  untitled: string
): string {
  const trimmedTitle = title.trim()
  if (trimmedTitle && trimmedTitle !== sessionId.trim()) return trimmedTitle
  return untitled
}
