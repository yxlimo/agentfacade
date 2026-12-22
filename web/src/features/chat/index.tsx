import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ToolCallMessagePartProps,
} from '@assistant-ui/react'
import { Loader2, Send, Square } from 'lucide-react'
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
import { postChatCompact } from './api'
import {
  estimateContextChars,
  toWireMessages,
  wireMessagesToThread,
} from './messages'

const COMPACT_COMMAND = '/compact'
/** 粗估字符数到这个量再提示压缩；真正的判断在服务端。 */
const COMPACT_HINT_CHARS = 12000
/** 面板自生成的聊天会话 id：既作为落盘文件名，也作为网关会话头。 */
function newChatSessionId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return 'chat-' + cryptoApi.randomUUID().replace(/-/g, '')
  }
  return 'chat-' + Date.now().toString(36) + Math.random().toString(36).slice(2)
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
 */
export function ChatPage({ prefillPrompt }: { prefillPrompt?: string }) {
  const { t } = useTranslation()
  const models = usePublishedModels()
  const [modelId, setModelId] = useState('')
  const modelRef = useRef('')
  modelRef.current = modelId
  const sessionIdRef = useRef('')
  if (!sessionIdRef.current) sessionIdRef.current = newChatSessionId()

  // 预置提示词只填进输入框，不自动发送：发不发由操作者接着输入后决定。
  const [text, setText] = useState(prefillPrompt ?? '')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prefillFocusedRef = useRef(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [compactRunning, setCompactRunning] = useState(false)
  const [view, setView] = useState({ running: false, count: 0, contextChars: 0 })

  const adapter = useMemo(
    () =>
      createChatModelAdapter({
        model: () => modelRef.current,
        sessionId: () => sessionIdRef.current,
        onError: (message) => setFailure({ kind: 'stream', message }),
      }),
    []
  )
  const runtime = useLocalRuntime(adapter)
  const thread = runtime.thread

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
  const canType = modelId !== '' && !compactRunning

  // 带预置提示词进来时，输入框能打字了就把焦点交回去，让操作者直接接着写。
  // 没选模型时输入框是禁用的，这一步等选中模型后才生效，且只做一次。
  useEffect(() => {
    if (prefillPrompt && canType && !prefillFocusedRef.current) {
      prefillFocusedRef.current = true
      // 模型下拉框关上时会把焦点还给它自己，下一拍再聚焦才留得住。
      const timer = setTimeout(() => textareaRef.current?.focus(), 0)
      return () => clearTimeout(timer)
    }
  }, [prefillPrompt, canType])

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

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <PageShell
        title={t('chat.title')}
        actions={
          <div className='flex items-center gap-2'>
            <Select onValueChange={(value) => setModelId(value)}>
              <SelectTrigger aria-label={t('chat.modelLabel')} className='w-64'>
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
            {published.length === 0 ? (
              <span className='text-xs text-muted-foreground'>
                {t('chat.noModels')}
              </span>
            ) : null}
          </div>
        }
      >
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
              <div className='flex items-end gap-2'>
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
                  className='min-h-16 flex-1 resize-none'
                />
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

function AssistantMessage() {
  const { t } = useTranslation()
  return (
    <MessagePrimitive.Root className='mb-3'>
      <div className='grid gap-2 text-sm'>
        <MessagePrimitive.Parts
          components={{
            Text: ({ text }) => (
              <p className='whitespace-pre-wrap break-words'>{text}</p>
            ),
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
    <div className='rounded-md border px-3 py-2'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='font-mono text-xs font-medium'>{props.toolName}</span>
        {props.isError ? (
          <Badge variant='destructive'>{t('chat.toolFailed')}</Badge>
        ) : running ? (
          <Badge variant='outline'>{t('chat.toolRunning')}</Badge>
        ) : null}
      </div>
      <div className='mt-1 text-xs'>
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
    </div>
  )
}
