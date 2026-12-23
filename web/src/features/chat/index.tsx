import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useAuiState,
  useLocalRuntime,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react'
import {
  ArrowUp,
  GripHorizontal,
  Check,
  ChevronDown,
  History,
  Loader2,
  Pencil,
  Plus,
  Square,
  Wrench,
  X,
} from 'lucide-react'
import { cn } from 'cn'
import { PageShell } from '@/components/layout/page-shell'
import { ErrorState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { formatCompact, formatTokenCount } from '@/lib/format'
import { usePublishedModels } from '@/features/models/api'
import { createChatModelAdapter } from './adapter'
import {
  getChatSession,
  getChatSessions,
  postChatCompact,
  ChatHttpError,
  postChatSessionClose,
  postChatSessionRename,
} from './api'
import { MarkdownText } from './markdown'
import {
  estimateContextChars,
  toWireMessages,
  wireMessagesToThread,
} from './messages'
import type { ChatSessionDetail, ChatSessionSummary } from './types'
const COMPACT_COMMAND = '/compact'
/** 粗估字符数到这个量再提示压缩；真正的判断在服务端。 */
const COMPACT_HINT_CHARS = 12000
/** 上次选中的会话 id 与未发送草稿的本地记忆键：切页/重挂载后据此恢复。 */
const SESSION_STORAGE_KEY = 'agentfacade.chat.sessionId'
const SESSION_HISTORY_KEY = 'agentfacade.chat.sessionHistory'
const DRAFT_STORAGE_KEY = 'agentfacade.chat.draft'
/** 聊天窗口高度的本地记忆键：拖拽或键盘调整后的像素高度，重挂载时据此恢复。 */
const WINDOW_HEIGHT_STORAGE_KEY = 'agentfacade.chat.windowHeight'
const WINDOW_MIN_HEIGHT = 320
const WINDOW_MAX_HEIGHT = 4096
const WINDOW_KEYBOARD_STEP = 32

function clampWindowHeight(value: number): number {
  return Math.min(WINDOW_MAX_HEIGHT, Math.max(WINDOW_MIN_HEIGHT, Math.round(value)))
}

/** 合法数字才生效并夹到合法区间；读不到或非数字时回落到默认 clamp 高度（null 表示无内联高度）。 */
function storedWindowHeight(): number | null {
  const raw = storedValue(WINDOW_HEIGHT_STORAGE_KEY)
  if (raw === null) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? clampWindowHeight(parsed) : null
}

/** 默认 clamp高度在拿不到真实布局（如无布局环境）时的像素估算，与 CSS clamp(20rem,60vh,44rem) 对齐。 */
function defaultWindowHeightPx(): number {
  const viewportHeight = globalThis.window?.innerHeight
  if (typeof viewportHeight === 'number' && Number.isFinite(viewportHeight) && viewportHeight > 0) {
    return Math.min(704, Math.max(WINDOW_MIN_HEIGHT, viewportHeight * 0.6))
  }
  return 480
}
/** 思考档位未选时的哨兵值：Radix Select 不接受空字符串做 Item 值。 */
const EFFORT_DEFAULT = '__default__'

/** 面板自生成的聊天会话 id：既作为落盘文件名，也作为网关会话头。 */
function newChatSessionId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return 'chat-' + cryptoApi.randomUUID().replace(/-/g, '')
  }
  return 'chat-' + Date.now().toString(36) + Math.random().toString(36).slice(2)
}

function storedValue(key: string): string | null {
  try {
    const value = globalThis.localStorage?.getItem(key)
    return value && value !== '' ? value : null
  } catch {
    return null
  }
}

function storeValue(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value)
  } catch {
    // 本地记忆只是恢复手段，存不下也不能让聊天页崩。
  }
}

/** 最近停留过的会话 id（旧到新），关闭当前会话时用来回到上一个。 */
function storedSessionHistory(): string[] {
  const raw = storedValue(SESSION_HISTORY_KEY)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item !== '')
      : []
  } catch {
    return []
  }
}
type Failure = { kind: 'stream' | 'compact'; message: string }

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** updatedAt 可能是毫秒数（真实接口）或 ISO 字符串（夹具），两种都渲染成本地时间。 */
function formatSessionTime(value: unknown): string {
  const date =
    typeof value === 'number'
      ? new Date(value)
      : typeof value === 'string'
        ? new Date(value)
        : null
  if (!date || Number.isNaN(date.getTime()) || date.getTime() === 0) return ''
  return date.toLocaleString()
}

/**
 * 内置 Agent 聊天页。
 *
 * 运行时用 assistant-ui 的 LocalRuntime，模型调用走自定义适配器：
 * POST /admin/chat/stream 的 SSE 帧累计成一条 assistant 消息。
 * /compact 是本地命令，先压缩再整体替换线程。
 * 历史会话走 GET /admin/chat/sessions：顶部标签栏切换，选中 id 记在
 * localStorage 里，重挂载时按 id 把消息拉回来。
 */
export function ChatPage({ prefillPrompt }: { prefillPrompt?: string }) {
  const { t } = useTranslation()
  const models = usePublishedModels()
  const [modelId, setModelId] = useState('')
  const modelRef = useRef('')
  modelRef.current = modelId
  const [effort, setEffort] = useState('')
  const effortRef = useRef('')
  effortRef.current = effort
  // 聊天窗口高度：null 表示用默认 clamp 高度，数字表示拖拽/键盘调整后持久化的内联高度。
  const [windowHeight, setWindowHeight] = useState<number | null>(() => storedWindowHeight())
  const windowHeightRef = useRef<number | null>(windowHeight)
  const chatWindowRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ startY: number; startHeight: number } | null>(null)
  const applyWindowHeight = useCallback((value: number) => {
    const next = clampWindowHeight(value)
    windowHeightRef.current = next
    setWindowHeight(next)
    storeValue(WINDOW_HEIGHT_STORAGE_KEY, String(next))
  }, [])
  const currentWindowHeight = useCallback((): number => {
    if (windowHeightRef.current !== null) return windowHeightRef.current
    const rectHeight = chatWindowRef.current?.getBoundingClientRect().height
    if (typeof rectHeight === 'number' && Number.isFinite(rectHeight) && rectHeight >= WINDOW_MIN_HEIGHT) {
      return clampWindowHeight(rectHeight)
    }
    return clampWindowHeight(defaultWindowHeightPx())
  }, [])
  // 向上拖（clientY 减小）增加高度，向下拖减小；在拖拽起点高度上按位移绝对计算。
  const moveWindowDrag = useCallback(
    (clientY: number) => {
      const drag = dragRef.current
      if (!drag) return
      applyWindowHeight(drag.startHeight + (drag.startY - clientY))
    },
    [applyWindowHeight]
  )
  const endWindowDrag = useCallback(() => {
    dragRef.current = null
  }, [])
  useEffect(() => {
    const onMove = (event: PointerEvent) => moveWindowDrag(event.clientY)
    const onUp = () => endWindowDrag()
    globalThis.window?.addEventListener('pointermove', onMove)
    globalThis.window?.addEventListener('pointerup', onUp)
    globalThis.window?.addEventListener('pointercancel', onUp)
    return () => {
      globalThis.window?.removeEventListener('pointermove', onMove)
      globalThis.window?.removeEventListener('pointerup', onUp)
      globalThis.window?.removeEventListener('pointercancel', onUp)
    }
  }, [moveWindowDrag, endWindowDrag])
  const startWindowDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    dragRef.current = { startY: event.clientY, startHeight: currentWindowHeight() }
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // 无捕获时靠窗口监听继续拖拽
    }
  }
  const keyResizeWindow = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      applyWindowHeight(currentWindowHeight() + WINDOW_KEYBOARD_STEP)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      applyWindowHeight(currentWindowHeight() - WINDOW_KEYBOARD_STEP)
    } else if (event.key === 'Home') {
      event.preventDefault()
      applyWindowHeight(WINDOW_MIN_HEIGHT)
    } else if (event.key === 'End') {
      event.preventDefault()
      applyWindowHeight(WINDOW_MAX_HEIGHT)
    }
  }

  const rememberedSessionRef = useRef<string | null>(storedValue(SESSION_STORAGE_KEY))
  const sessionIdRef = useRef('')
  if (!sessionIdRef.current) {
    // 带 ?prompt= 进来时渲染期就定下一个全新 id（只作当前展示与发送用，
    // 确认进入后才写 localStorage）；无 prompt 时先用记住的 id 占位，
    // 拉到列表后按服务端顺序校正，未确认前不写 localStorage。
    sessionIdRef.current =
      prefillPrompt !== undefined
        ? newChatSessionId()
        : (rememberedSessionRef.current ?? newChatSessionId())
  }
  const [activeSessionId, setActiveSessionId] = useState(sessionIdRef.current)
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([])
  const [sessionError, setSessionError] = useState<string | null>(null)
  const [resumeOpen, setResumeOpen] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const loadSeqRef = useRef(0)
  const historyRef = useRef<string[]>(storedSessionHistory())
  const persistHistory = useCallback(() => {
    storeValue(SESSION_HISTORY_KEY, JSON.stringify(historyRef.current.slice(-20)))
  }, [])
  const rememberVisitedSession = useCallback(
    (id: string) => {
      if (!id) return
      historyRef.current = [...historyRef.current.filter((item) => item !== id), id].slice(-20)
      persistHistory()
    },
    [persistHistory]
  )
  const forgetVisitedSession = useCallback(
    (id: string) => {
      historyRef.current = historyRef.current.filter((item) => item !== id)
      persistHistory()
    },
    [persistHistory]
  )


  // 不在挂载时立刻写 localStorage：初始 id 可能还没被服务端列表确认存在。
  // 确认选中（有效的历史会话、无会话时的新会话、或 prompt 强制的新会话）后
  // 由 activateSession 统一持久化。
  const activateSession = useCallback((id: string) => {
    sessionIdRef.current = id
    setActiveSessionId(id)
    storeValue(SESSION_STORAGE_KEY, id)
  }, [])

  // 返回本次拉到的列表（失败返回 null），供首次进入时按服务端顺序选会话。
  const refreshSessions = useCallback(async (): Promise<ChatSessionSummary[] | null> => {
    try {
      const response = await getChatSessions()
      const list = response.sessions ?? []
      setSessions(list)
      setSessionError(null)
      return list
    } catch (error) {
      setSessionError(errorText(error))
      return null
    }
  }, [])

  // 预置提示词只填进输入框，不自动发送；没有预置时恢复上次未发送的草稿。
  const [text, setText] = useState(prefillPrompt ?? storedValue(DRAFT_STORAGE_KEY) ?? '')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prefillFocusedRef = useRef(false)
  useEffect(() => {
    storeValue(DRAFT_STORAGE_KEY, text)
  }, [text])
  const [failure, setFailure] = useState<Failure | null>(null)
  const [compactRunning, setCompactRunning] = useState(false)
  const [view, setView] = useState({ running: false, count: 0, contextChars: 0 })

  const adapter = useMemo(
    () =>
      createChatModelAdapter({
        model: () => modelRef.current,
        sessionId: () => sessionIdRef.current,
        effort: () => effortRef.current,
        onError: (message) => setFailure({ kind: 'stream', message }),
        // 后端每轮落盘：流结束后刷新会话列表，标题与顺序跟着服务端走。
        onFinish: () => void refreshSessions(),
      }),
    [refreshSessions]
  )
  const runtime = useLocalRuntime(adapter)
  const thread = runtime.thread

  const applySessionDetail = useCallback(
    (detail: ChatSessionDetail) => {
      thread.reset(wireMessagesToThread(detail.messages, 'session'))
      if (detail.model) setModelId(detail.model)
      setSessionError(null)
    },
    [thread]
  )

  // 首次进入定会话（只跑一次，期间的切换/新对话会让 seq 失效，自动放弃）：
  // - 带 ?prompt=（prefillPrompt 已定义）：强制进入渲染期生成的新会话，
  //   不拉旧会话详情、不恢复 localStorage 里的旧 id；确认后持久化新 id。
  // - 无 prompt：拉列表后优先恢复 localStorage 记住且仍在列表里的会话，
  //   否则进列表第一个（服务端按 updatedAt 降序，即最后使用的）；列表为空
  //   则进新会话。记住的 id 已失效（不在列表/详情 404）时静默往后试列表里
  //   的会话，都不可用再回退新会话，不显示「会话不存在」类错误。
  useEffect(() => {
    let cancelled = false
    const seq = ++loadSeqRef.current
    void (async () => {
      const list = await refreshSessions()
      if (cancelled || loadSeqRef.current !== seq) return
      if (prefillPrompt !== undefined) {
        activateSession(sessionIdRef.current)
        return
      }
      if (!list) return
      const remembered = rememberedSessionRef.current
      const candidates: string[] = []
      if (remembered && list.some((session) => session.id === remembered)) {
        candidates.push(remembered)
      }
      for (const session of list) {
        if (!candidates.includes(session.id)) candidates.push(session.id)
      }
      for (const candidate of candidates) {
        try {
          const detail = await getChatSession(candidate)
          if (cancelled || loadSeqRef.current !== seq) return
          activateSession(detail.id || candidate)
          applySessionDetail(detail)
          return
        } catch {
          if (cancelled || loadSeqRef.current !== seq) return
          // 详情拿不到（404/已被归档等）：静默试下一个候选，不把错误留给界面。
        }
      }
      if (cancelled || loadSeqRef.current !== seq) return
      const fallbackId = remembered
        ? newChatSessionId()
        : sessionIdRef.current || newChatSessionId()
      activateSession(fallbackId)
      setSessionError(null)
    })()
    return () => {
      cancelled = true
    }
  }, [activateSession, applySessionDetail, prefillPrompt, refreshSessions])

  useEffect(() => {
    const update = () => {
      const state = thread.getState()
      setView({
        running: state.isRunning,
        count: state.messages.length,
        contextChars: estimateContextChars(state.messages),
      })
    }
    update()
    return thread.subscribe(update)
  }, [thread])
  const published = (models.data?.models ?? []).filter(
    (model) => model.published
  )
  const selectedModel = published.find((model) => model.id === modelId)
  const rawEffortOptions =
    selectedModel?.effective?.effortOptions && selectedModel.effective.effortOptions.length > 0
      ? selectedModel.effective.effortOptions
      : (selectedModel?.effortOptions ?? [])
  const effortOptions = rawEffortOptions.filter((level) => level !== '')
  // 换模型或目录更新后，已选档位不在新选项里就回落到模型默认（不传 effort）。
  const effortKey = effortOptions.join(',')
  useEffect(() => {
    if (effort && !effortKey.split(',').includes(effort)) setEffort('')
  }, [effort, effortKey])
  const contextLimit =
    selectedModel?.effective?.contextWindow || selectedModel?.contextWindow || 0
  const contextUsed = Math.ceil(view.contextChars / 4)
  const contextUsage = t('chat.contextUsage', {
    used: formatCompact(contextUsed).replace(/\s+/g, ''),
    limit: contextLimit > 0 ? formatTokenCount(contextLimit) : '?',
  })
  const changeModel = (value: string) => {
    setModelId(value)
    setEffort('')
  }

  const canType = modelId !== '' && !compactRunning

  // 带预置提示词进来时，输入框能打字了就把焦点交回去，让操作者直接接着写。
  // 没选模型时输入框是禁用的，这一步等选中模型后才生效，且只做一次。
  useEffect(() => {
    if (prefillPrompt && canType && !prefillFocusedRef.current) {
      prefillFocusedRef.current = true
      // 模型下拉框关上时会把焦点还给它自己，下一拍再聚焦才留得住；
      // 受控下拉关上后的还原焦点可能晚一拍，50ms 处再补一次。
      const focusInput = () => textareaRef.current?.focus()
      const first = setTimeout(focusInput, 0)
      const second = setTimeout(focusInput, 50)
      return () => {
        clearTimeout(first)
        clearTimeout(second)
      }
    }
  }, [prefillPrompt, canType])

  const switchToSession = async (id: string) => {
    if (id === sessionIdRef.current) return
    thread.cancelRun()
    setFailure(null)
    const seq = ++loadSeqRef.current
    const previous = sessionIdRef.current
    try {
      const detail = await getChatSession(id)
      if (loadSeqRef.current !== seq) return
      if (previous && previous !== id) rememberVisitedSession(previous)
      forgetVisitedSession(detail.id || id)
      activateSession(detail.id || id)
      applySessionDetail(detail)
    } catch (error) {
      if (loadSeqRef.current !== seq) return
      setSessionError(errorText(error))
    }
  }

  // 只有已落盘的会话能重命名：未落盘的临时标签在服务端没有记录。
  const startRename = (session: ChatSessionSummary) => {
    if (!sessions.some((item) => item.id === session.id)) return
    setRenamingId(session.id)
    setRenameDraft(session.title ?? '')
    setSessionError(null)
  }
  const cancelRename = () => {
    setRenamingId(null)
    setRenameDraft('')
  }
  const saveRename = async (id: string) => {
    const title = renameDraft.trim()
    if (!title) {
      setSessionError(t('chat.renameEmpty'))
      return
    }
    try {
      const result = await postChatSessionRename(id, title)
      const savedTitle = result.title || title
      setSessions((current) =>
        current.map((session) =>
          session.id === id ? { ...session, title: savedTitle } : session
        )
      )
      setRenamingId(null)
      setRenameDraft('')
      setSessionError(null)
    } catch (error) {
      setSessionError(errorText(error))
    }
  }
  const toggleResume = () => {
    setResumeOpen((current) => {
      const next = !current
      if (next) void refreshSessions()
      return next
    })
  }
  const resumeSession = (id: string) => {
    setResumeOpen(false)
    cancelRename()
    void switchToSession(id)
  }

  const startNewSession = () => {
    const previous = sessionIdRef.current
    thread.cancelRun()
    loadSeqRef.current += 1
    setFailure(null)
    setSessionError(null)
    if (previous) rememberVisitedSession(previous)
    const next = newChatSessionId()
    forgetVisitedSession(next)
    activateSession(next)
    thread.reset([])
  }

  const closeCurrentSession = async () => {
    const closing = sessionIdRef.current
    try {
      await postChatSessionClose(closing)
    } catch (error) {
      // 未落盘的新会话在服务端没有记录（404），按未保存处理继续关闭；
      // 其余错误停下来提示，不能假装已归档。
      if (!(error instanceof ChatHttpError && error.status === 404)) {
        setSessionError(errorText(error))
        return
      }
    }
    setSessions((current) => current.filter((session) => session.id !== closing))
    forgetVisitedSession(closing)
    thread.cancelRun()
    setFailure(null)
    setSessionError(null)
    const seq = ++loadSeqRef.current
    let detail: ChatSessionDetail | null = null
    let targetId = ''
    while (historyRef.current.length > 0) {
      const candidate = historyRef.current[historyRef.current.length - 1]!
      historyRef.current = historyRef.current.slice(0, -1)
      persistHistory()
      if (candidate === closing) continue
      try {
        detail = await getChatSession(candidate)
        if (loadSeqRef.current !== seq) return
        targetId = detail.id || candidate
        break
      } catch {
        // 上一个停留的会话可能只是尚未落盘的临时会话，继续往前找。
      }
    }
    if (detail) {
      activateSession(targetId)
      applySessionDetail(detail)
      return
    }
    const next = newChatSessionId()
    forgetVisitedSession(next)
    activateSession(next)
    thread.reset([])
  }
  const runCompact = async () => {
    if (!modelId) {
      setFailure({ kind: 'compact', message: t('chat.compactNeedModel') })
      return
    }
    const state = thread.getState()
    if (state.messages.length === 0) {
      setFailure({ kind: 'compact', message: t('chat.compactEmpty') })
      return
    }
    setFailure(null)
    setCompactRunning(true)
    try {
      const response = await postChatCompact({
        model: modelId,
        sessionId: sessionIdRef.current,
        messages: toWireMessages(state.messages),
      })
      thread.reset(wireMessagesToThread(response.messages))
    } catch (error) {
      // 压缩失败不动线程：原来的消息还在。
      setFailure({ kind: 'compact', message: errorText(error) })
    } finally {
      setCompactRunning(false)
    }
  }

  const send = () => {
    const value = text.trim()
    if (value === '') return
    if (!modelId) {
      setFailure({ kind: 'stream', message: t('chat.needModel') })
      return
    }
    setText('')
    setFailure(null)
    if (value === COMPACT_COMMAND) {
      void runCompact()
      return
    }
    void thread.append(value)
  }

  const stop = () => {
    setFailure(null)
    thread.cancelRun()
  }

  const retry = () => {
    const current = failure
    setFailure(null)
    if (!current) return
    if (current.kind === 'compact') {
      void runCompact()
      return
    }
    const messages = thread.getState().messages
    const lastUser = [...messages].reverse().find((message) => message.role === 'user')
    if (lastUser) thread.startRun({ parentId: lastUser.id })
  }

  if (models.isError) {
    return (
      <PageShell title={t('chat.title')}>
        <ErrorState error={models.error} onRetry={() => void models.refetch()} />
      </PageShell>
    )
  }

  // 当前会话还没落盘时不在服务端列表里，先以未命名标签显示并选中；落盘后由列表接管。
  const activeListed = sessions.some((session) => session.id === activeSessionId)
  const tabSessions: ChatSessionSummary[] = activeListed
    ? sessions
    : [
        {
          id: activeSessionId,
          title: '',
          model: modelId,
          createdAt: 0,
          updatedAt: 0,
          messageCount: view.count,
        },
        ...sessions,
      ]

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <PageShell title={t('chat.title')}>
        <div
          data-testid='chat-session-bar'
          className='sticky top-16 z-30 flex flex-col gap-1 bg-background py-1'
        >
          <div className='flex flex-wrap items-center gap-1'>
            <div
              role='tablist'
              aria-label={t('chat.sessionsLabel')}
              className='flex flex-wrap items-center gap-1'
            >
              {tabSessions.map((session) => {
                const active = session.id === activeSessionId
                const label = session.title || t('chat.untitledSession')
                const persisted = sessions.some((item) => item.id === session.id)
                const tabClass = active
                  ? 'flex max-w-64 items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground'
                  : 'flex max-w-64 items-center gap-1 rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted'
                if (renamingId === session.id) {
                  return (
                    <span key={session.id} className={tabClass}>
                      <input
                        aria-label={t('chat.renameSessionLabel')}
                        value={renameDraft}
                        autoFocus
                        onChange={(event) => setRenameDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            void saveRename(session.id)
                          } else if (event.key === 'Escape') {
                            cancelRename()
                          }
                        }}
                        className='w-36 min-w-0 bg-transparent outline-none'
                      />
                      <button
                        type='button'
                        aria-label={t('chat.renameSave')}
                        title={t('chat.renameSave')}
                        onClick={() => void saveRename(session.id)}
                        className='shrink-0'
                      >
                        <Check className='size-3.5' />
                      </button>
                      <button
                        type='button'
                        aria-label={t('chat.renameCancel')}
                        title={t('chat.renameCancel')}
                        onClick={cancelRename}
                        className='shrink-0'
                      >
                        <X className='size-3.5' />
                      </button>
                    </span>
                  )
                }
                return (
                  <span key={session.id} className={tabClass}>
                    <button
                      type='button'
                      role='tab'
                      aria-selected={active}
                      title={session.title || session.id}
                      onClick={() => void switchToSession(session.id)}
                      onDoubleClick={() => startRename(session)}
                      className='min-w-0 truncate'
                    >
                      {label}
                    </button>
                    {persisted ? (
                      <button
                        type='button'
                        aria-label={t('chat.renameSession')}
                        title={t('chat.renameSession')}
                        onClick={(event) => {
                          event.stopPropagation()
                          startRename(session)
                        }}
                        className='shrink-0'
                      >
                        <Pencil className='size-3.5' />
                      </button>
                    ) : null}
                  </span>
                )
              })}
            </div>
            <Button
              type='button'
              size='sm'
              variant='outline'
              onClick={startNewSession}
            >
              <Plus />
              {t('chat.newSession')}
            </Button>
            <Button
              type='button'
              size='sm'
              variant='outline'
              aria-expanded={resumeOpen}
              onClick={toggleResume}
            >
              <History />
              {t('chat.resumeSession')}
            </Button>
            <Button
              type='button'
              size='icon-sm'
              variant='ghost'
              aria-label={t('chat.closeSession')}
              title={t('chat.closeSession')}
              onClick={() => void closeCurrentSession()}
              className='ml-auto'
            >
              <X />
            </Button>
          </div>
          {resumeOpen ? (
            <div
              role='dialog'
              aria-label={t('chat.resumeHistory')}
              className='mt-2 rounded-md border px-3 py-2'
            >
              <div className='mb-1 flex items-center justify-between'>
                <span className='text-xs font-medium'>{t('chat.resumeHistory')}</span>
                <button
                  type='button'
                  aria-label={t('chat.closeSession')}
                  onClick={() => setResumeOpen(false)}
                  className='shrink-0'
                >
                  <X className='size-3.5' />
                </button>
              </div>
              {sessions.length === 0 ? (
                <p className='py-2 text-xs text-muted-foreground'>{t('chat.resumeEmpty')}</p>
              ) : (
                <ul className='flex flex-col'>
                  {sessions.map((session) => {
                    const updated = formatSessionTime(session.updatedAt)
                    return (
                      <li key={session.id}>
                        <button
                          type='button'
                          onClick={() => resumeSession(session.id)}
                          className='flex w-full items-baseline justify-between gap-2 rounded px-1 py-1 text-left text-xs hover:bg-muted'
                        >
                          <span className='min-w-0 truncate'>
                            {session.title || t('chat.untitledSession')}
                          </span>
                          {updated ? (
                            <span className='shrink-0 text-muted-foreground'>{updated}</span>
                          ) : null}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          ) : null}
          {sessionError ? (
            <p className='text-xs text-destructive' data-testid='chat-session-error'>
              {sessionError}
            </p>
          ) : null}
        </div>
        <Card
          ref={chatWindowRef}
          data-testid='chat-window'
          style={windowHeight !== null ? { height: windowHeight } : undefined}
          className='relative flex h-[clamp(20rem,60vh,44rem)] shrink-0 gap-0 overflow-hidden py-0'
        >
          <ThreadPrimitive.Root className='flex min-h-0 flex-1 flex-col'>
            <ThreadPrimitive.Viewport
              className='min-h-0 flex-1 overflow-y-auto px-4 py-4'
              autoScroll
            >
              {view.count === 0 ? (
                <p className='py-10 text-center text-sm text-muted-foreground'>
                  {t('chat.empty')}
                </p>
              ) : null}
              <ThreadPrimitive.Messages
                components={{
                  UserMessage,
                  AssistantMessage,
                  SystemMessage: AssistantMessage,
                }}
              />
            </ThreadPrimitive.Viewport>
            <div className='grid gap-2 border-t px-4 py-3'>
              {compactRunning ? (
                <p className='text-xs text-muted-foreground'>
                  {t('chat.compactRunning')}
                </p>
              ) : null}
              {failure ? (
                <div
                  role='alert'
                  className='flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive'
                >
                  <span className='min-w-0 flex-1 break-words'>
                    {failure.message}
                  </span>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    onClick={retry}
                  >
                    {t('chat.retry')}
                  </Button>
                </div>
              ) : null}
              {view.contextChars >= COMPACT_HINT_CHARS ? (
                <p className='text-xs text-muted-foreground'>
                  {t('chat.compactHint')}
                </p>
              ) : null}
              <div className='rounded-lg border border-input bg-background shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50'>
                <Textarea
                  ref={textareaRef}
                  aria-label={t('chat.composerLabel')}
                  placeholder={t('chat.composerPlaceholder')}
                  value={text}
                  disabled={!canType}
                  onChange={(event) => setText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      if (canType && !view.running) send()
                    }
                  }}
                  rows={2}
                  className='min-h-16 w-full resize-none border-0 bg-transparent shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent'
                />
                <div className='flex flex-wrap items-center justify-end gap-2 px-2 pb-2'>
                  {published.length === 0 ? (
                    <span className='mr-auto text-xs text-muted-foreground'>
                      {t('chat.noModels')}
                    </span>
                  ) : null}
                  <Select
                    value={modelId}
                    onValueChange={changeModel}
                    disabled={published.length === 0}
                  >
                    <SelectTrigger
                      aria-label={t('chat.modelLabel')}
                      className='h-8 w-56 max-w-full'
                    >
                      <SelectValue placeholder={t('chat.modelPlaceholder')} />
                    </SelectTrigger>
                    <SelectContent>
                      {published.map((model) => (
                        <SelectItem key={model.id} value={model.id}>
                          {model.displayName || model.id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {effortOptions.length > 0 ? (
                    <Select
                      value={effort || EFFORT_DEFAULT}
                      onValueChange={(value) =>
                        setEffort(value === EFFORT_DEFAULT ? '' : value)
                      }
                    >
                      <SelectTrigger
                        aria-label={t('chat.effortLabel')}
                        className='h-8 w-36 max-w-full'
                      >
                        <SelectValue placeholder={t('chat.effortDefault')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={EFFORT_DEFAULT}>
                          {t('chat.effortDefault')}
                        </SelectItem>
                        {effortOptions.map((level) => (
                          <SelectItem key={level} value={level}>
                            {level}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                  <span
                    aria-label={t('chat.contextLabel')}
                    className='text-xs tabular-nums text-muted-foreground'
                  >
                    {contextUsage}
                  </span>
                  {view.running ? (
                    <Button
                      type='button'
                      size='icon-sm'
                      aria-label={t('chat.stop')}
                      title={t('chat.stop')}
                      onClick={stop}
                      className='size-8 rounded-full'
                    >
                      <Square className='size-3 fill-current' />
                    </Button>
                  ) : (
                    <Button
                      type='button'
                      size='icon-sm'
                      aria-label={t('chat.send')}
                      title={t('chat.send')}
                      disabled={!canType || text.trim() === ''}
                      onClick={send}
                      className='size-8 rounded-full'
                    >
                      {compactRunning ? <Loader2 className='animate-spin' /> : <ArrowUp className='size-4' />}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </ThreadPrimitive.Root>
          <div
            role='separator'
            aria-orientation='horizontal'
            aria-label={t('chat.resizeWindow')}
            title={t('chat.resizeWindow')}
            tabIndex={0}
            data-testid='chat-window-resize-handle'
            onPointerDown={startWindowDrag}
            onPointerMove={(event) => moveWindowDrag(event.clientY)}
            onPointerUp={(event) => {
              endWindowDrag()
              try {
                event.currentTarget.releasePointerCapture?.(event.pointerId)
              } catch {
                // 指针已结束时释放捕获可能抛错，无需处理
              }
            }}
            onPointerCancel={endWindowDrag}
            onKeyDown={keyResizeWindow}
            className='absolute right-3 bottom-1 z-20 flex h-4 w-10 cursor-ns-resize touch-none items-center justify-center rounded text-muted-foreground select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
          >
            <GripHorizontal className='size-4' />
          </div>
        </Card>
      </PageShell>
    </AssistantRuntimeProvider>
  )
}

function UserMessage() {
  return (
    <MessagePrimitive.Root className='mb-3 flex justify-end'>
      <div className='max-w-[80%] rounded-lg bg-muted px-3 py-2 text-sm'>
        <MessagePrimitive.Parts
          components={{
            Text: ({ text }) => (
              <p className='whitespace-pre-wrap break-words'>{text}</p>
            ),
          }}
        />
      </div>
    </MessagePrimitive.Root>
  )
}

function ProcessPanel({
  part,
  children,
}: {
  part: { indices?: readonly number[] }
  children: ReactNode
}) {
  const { t } = useTranslation()
  const parts = useAuiState((state) => state.message.parts)
  const running = useAuiState((state) => state.message.status?.type === 'running')
  const [open, setOpen] = useState(running)
  const wasRunning = useRef(running)
  useEffect(() => {
    if (wasRunning.current && !running) setOpen(false)
    wasRunning.current = running
  }, [running])
  const indices = part.indices ?? []
  const reasoningCount = indices.filter((index) => parts[index]?.type === 'reasoning').length
  const toolCount = indices.filter((index) => parts[index]?.type === 'tool-call').length
  return (
    <section
      className='rounded-lg border bg-muted/30'
      data-testid='chat-process-panel'
    >
      <button
        type='button'
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className='flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-muted-foreground hover:bg-muted/50'
      >
        <Wrench className='size-3.5 shrink-0' />
        <span className='font-medium text-foreground'>{t('chat.process')}</span>
        {reasoningCount > 0 ? (
          <Badge variant='secondary'>
            {t('chat.reasoningCount', { n: reasoningCount })}
          </Badge>
        ) : null}
        {toolCount > 0 ? (
          <Badge variant='secondary'>{t('chat.toolCount', { n: toolCount })}</Badge>
        ) : null}
        {running ? <Badge variant='outline'>{t('chat.toolRunning')}</Badge> : null}
        <ChevronDown
          className={cn(
            'ms-auto size-4 shrink-0 transition-transform',
            open && 'rotate-180'
          )}
        />
      </button>
      {open ? <div className='grid gap-2 border-t px-3 py-2'>{children}</div> : null}
    </section>
  )
}

function ReasoningBlock({ text }: { text: string }) {
  const { t } = useTranslation()
  return (
    <div
      className='rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground'
      data-testid='chat-reasoning'
    >
      <div className='select-none font-medium'>{t('chat.reasoning')}</div>
      <p className='mt-1 whitespace-pre-wrap break-words'>{text}</p>
    </div>
  )
}

function AssistantMessage() {
  const parts = useAuiState((state) => state.message.parts)
  const hasProcess = parts.some(
    (part) => part.type === 'reasoning' || part.type === 'tool-call'
  )
  const lastPart = parts[parts.length - 1]
  const finalTextPart =
    lastPart && lastPart.type === 'text' && lastPart.text.trim() !== ''
      ? lastPart
      : undefined
  return (
    <MessagePrimitive.Root className='mb-3'>
      <div className='grid gap-2 text-sm'>
        <MessagePrimitive.GroupedParts
          groupBy={(part) => {
            if (!hasProcess || part === finalTextPart) {
              return []
            }
            return ['group-process'] as const
          }}
        >
          {({ part, children }) => {
            switch (part.type) {
              case 'group-process':
                return <ProcessPanel part={part}>{children}</ProcessPanel>
              case 'text':
                return <MarkdownText />
              case 'reasoning':
                return <ReasoningBlock text={part.text} />
              case 'tool-call':
                return part.toolUI ?? <ToolCard {...part} />
              case 'indicator':
                return <Loader2 className='size-4 animate-spin text-muted-foreground' />
              default:
                return null
            }
          }}
        </MessagePrimitive.GroupedParts>
      </div>
    </MessagePrimitive.Root>
  )
}

function ToolCard(props: ToolCallMessagePartProps) {
  const { t } = useTranslation()
  const running = props.result === undefined && props.status?.type === 'running'
  return (
    <details className='rounded-md border px-3 py-2'>
      <summary className='flex cursor-pointer flex-wrap items-center gap-2 select-none'>
        <span className='font-mono text-xs font-medium'>{props.toolName}</span>
        {props.isError ? (
          <Badge variant='destructive'>{t('chat.toolFailed')}</Badge>
        ) : running ? (
          <Badge variant='outline'>{t('chat.toolRunning')}</Badge>
        ) : (
          <Badge variant='secondary'>{t('chat.toolDone')}</Badge>
        )}
      </summary>
      <div className='mt-2 text-xs'>
        <div className='select-none text-muted-foreground'>{t('chat.toolArgs')}</div>
        <pre className='mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono'>
          {JSON.stringify(props.args ?? {}, null, 2)}
        </pre>
      </div>
      {props.result !== undefined ? (
        <div className='mt-1 text-xs'>
          <div className='select-none text-muted-foreground'>
            {t('chat.toolResult')}
          </div>
          <pre
            className='mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono'
            data-error={props.isError ? 'true' : undefined}
          >
            {typeof props.result === 'string'
              ? props.result
              : JSON.stringify(props.result, null, 2)}
          </pre>
        </div>
      ) : null}
    </details>
  )
}
