import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react'
import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import { Loader2, Plus, Send, Square } from 'lucide-react'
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
import { usePublishedModels } from '@/features/models/api'
import { createChatModelAdapter } from './adapter'
import { getChatSession, getChatSessions, postChatCompact } from './api'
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
const DRAFT_STORAGE_KEY = 'agentfacade.chat.draft'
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

type Failure = { kind: 'stream' | 'compact'; message: string }

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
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

  const rememberedSessionRef = useRef<string | null>(storedValue(SESSION_STORAGE_KEY))
  const sessionIdRef = useRef('')
  if (!sessionIdRef.current) {
    sessionIdRef.current = rememberedSessionRef.current ?? newChatSessionId()
  }
  const [activeSessionId, setActiveSessionId] = useState(sessionIdRef.current)
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([])
  const [sessionError, setSessionError] = useState<string | null>(null)
  const loadSeqRef = useRef(0)


  // 首次挂载就把当前 sessionId 记下来：还没切过会话时重挂载也能恢复同一条。
  useEffect(() => {
    storeValue(SESSION_STORAGE_KEY, sessionIdRef.current)
  }, [])
  const activateSession = useCallback((id: string) => {
    sessionIdRef.current = id
    setActiveSessionId(id)
    storeValue(SESSION_STORAGE_KEY, id)
  }, [])

  const refreshSessions = useCallback(async () => {
    try {
      const response = await getChatSessions()
      setSessions(response.sessions ?? [])
      setSessionError(null)
    } catch (error) {
      setSessionError(errorText(error))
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

  // 首次进入：先拉列表；localStorage 里有上次的 sessionId 就把那条会话恢复回来。
  useEffect(() => {
    let cancelled = false
    void (async () => {
      await refreshSessions()
      const remembered = rememberedSessionRef.current
      if (!remembered || cancelled) return
      const seq = ++loadSeqRef.current
      try {
        const detail = await getChatSession(remembered)
        if (cancelled || loadSeqRef.current !== seq) return
        applySessionDetail(detail)
      } catch (error) {
        if (cancelled || loadSeqRef.current !== seq) return
        setSessionError(errorText(error))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [applySessionDetail, refreshSessions])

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
  const effortOptions = (selectedModel?.effortOptions ?? []).filter(
    (level) => level !== ''
  )
  // 换模型或目录更新后，已选档位不在新选项里就回落到模型默认（不传 effort）。
  const effortKey = effortOptions.join(',')
  useEffect(() => {
    if (effort && !effortKey.split(',').includes(effort)) setEffort('')
  }, [effort, effortKey])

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
    try {
      const detail = await getChatSession(id)
      if (loadSeqRef.current !== seq) return
      activateSession(detail.id || id)
      applySessionDetail(detail)
    } catch (error) {
      if (loadSeqRef.current !== seq) return
      setSessionError(errorText(error))
    }
  }

  const startNewSession = () => {
    thread.cancelRun()
    loadSeqRef.current += 1
    setFailure(null)
    setSessionError(null)
    activateSession(newChatSessionId())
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
          createdAt: '',
          updatedAt: '',
          messageCount: view.count,
        },
        ...sessions,
      ]

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <PageShell title={t('chat.title')}>
        <div className='flex flex-col gap-1'>
          <div className='flex flex-wrap items-center gap-1'>
            <div
              role='tablist'
              aria-label={t('chat.sessionsLabel')}
              className='flex flex-wrap items-center gap-1'
            >
              {tabSessions.map((session) => {
                const active = session.id === activeSessionId
                const label = session.title || t('chat.untitledSession')
                return (
                  <button
                    key={session.id}
                    type='button'
                    role='tab'
                    aria-selected={active}
                    title={session.title || session.id}
                    onClick={() => void switchToSession(session.id)}
                    className={
                      active
                        ? 'max-w-56 truncate rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground'
                        : 'max-w-56 truncate rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted'
                    }
                  >
                    {label}
                  </button>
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
          </div>
          {sessionError ? (
            <p className='text-xs text-destructive' data-testid='chat-session-error'>
              {sessionError}
            </p>
          ) : null}
        </div>
        <Card className='flex min-h-0 flex-1 gap-0 overflow-hidden py-0'>
          <ThreadPrimitive.Root className='flex min-h-0 flex-1 flex-col'>
            <ThreadPrimitive.Viewport
              className='flex-1 overflow-y-auto px-4 py-4'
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
              <div className='flex flex-col gap-2'>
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
                  className='min-h-16 w-full flex-1 resize-none'
                />
                <div className='flex flex-wrap items-center justify-end gap-2'>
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
                      className='w-64 max-w-full'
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
                        className='w-44 max-w-full'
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
                  <span className='text-xs text-muted-foreground'>
                    {t('chat.contextUsage', { n: view.contextChars })}
                  </span>
                  {view.running ? (
                    <Button
                      type='button'
                      variant='outline'
                      aria-label={t('chat.stop')}
                      onClick={stop}
                    >
                      <Square />
                      {t('chat.stop')}
                    </Button>
                  ) : (
                    <Button
                      type='button'
                      aria-label={t('chat.send')}
                      disabled={!canType || text.trim() === ''}
                      onClick={send}
                    >
                      {compactRunning ? <Loader2 className='animate-spin' /> : <Send />}
                      {t('chat.send')}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </ThreadPrimitive.Root>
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

function MarkdownText() {
  return (
    <MarkdownTextPrimitive
      smooth={false}
      className='leading-relaxed break-words [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:font-semibold [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_pre]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5'
    />
  )
}

function AssistantMessage() {
  const { t } = useTranslation()
  return (
    <MessagePrimitive.Root className='mb-3'>
      <div className='grid gap-2 text-sm'>
        <MessagePrimitive.Parts
          components={{
            Text: MarkdownText,
            Reasoning: ({ text }) => (
              <details className='rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground'>
                <summary className='cursor-pointer select-none'>
                  {t('chat.reasoning')}
                </summary>
                <p className='mt-1 whitespace-pre-wrap break-words'>{text}</p>
              </details>
            ),
            tools: { Fallback: ToolCard },
          }}
        />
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
