import { MarkdownTextPrimitive } from '@assistant-ui/react-markdown'
import remarkGfm from 'remark-gfm'

/**
 * 助手消息的 Markdown：GFM 表格/自动链接/删除线，链接在新窗口打开，
 * 表格横向溢出时自己滚动，不把整列撑出聊天框。
 */
export function MarkdownText() {
  return (
    <MarkdownTextPrimitive
      smooth={false}
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ node: _node, ...props }) => (
          <a
            {...props}
            target='_blank'
            rel='noopener noreferrer'
            className='break-all text-primary underline underline-offset-2'
          />
        ),
        table: ({ node: _node, ...props }) => (
          <div className='my-2 max-w-full overflow-x-auto'>
            <table
              {...props}
              className='w-full border-collapse text-xs'
            />
          </div>
        ),
        th: ({ node: _node, ...props }) => (
          <th
            {...props}
            className='border px-2 py-1 text-left font-medium'
          />
        ),
        td: ({ node: _node, ...props }) => (
          <td {...props} className='border px-2 py-1 align-top' />
        ),
      }}
      className='leading-relaxed break-words [&_a]:text-primary [&_a]:underline [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:font-semibold [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1 [&_pre]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5'
    />
  )
}
