import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

/**
 * 列表行里的编辑按钮：平台、MCP、搜索源与插件列表共用这一份。
 *
 * 图标、尺寸、可访问名都统一在这里，行里不要再各写一份 Button + Pencil。
 */
export function EditButton({
  onClick,
  disabled,
  label,
}: {
  onClick: () => void
  disabled?: boolean
  label?: string
}) {
  const { t } = useTranslation()
  const text = label ?? t('common.edit')
  return (
    <Button
      type='button'
      size='icon-sm'
      variant='ghost'
      title={text}
      aria-label={text}
      disabled={disabled}
      onClick={onClick}
    >
      <Pencil />
    </Button>
  )
}
