import { createFileRoute } from '@tanstack/react-router'
import { ChatPage } from '@/features/chat'

/**
 * `?prompt=` 是别的页面带过来的预置提示词：只预填进输入框，不自动发送。
 * 不是字符串的取值转成字符串，没有这个参数时就是 undefined。
 */
function ChatRouteComponent() {
  const { prompt } = Route.useSearch()
  return <ChatPage prefillPrompt={prompt} />
}

export const Route = createFileRoute('/_authenticated/chat')({
  validateSearch: (search: Record<string, unknown>) => ({
    prompt:
      search.prompt === undefined || search.prompt === null
        ? undefined
        : String(search.prompt),
  }),
  component: ChatRouteComponent,
})
