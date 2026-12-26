import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

/**
 * 路由地址字段：标签、输入框与完整地址预览共用一处。
 *
 * 模板里的 `{origin}` 换成当前页面源，`{route}` 换成正在输入的路由地址；
 * 还没输入时保留 `{route}` 占位，让人看清完整地址的形状。
 */
export function routeAddressPreview(template: string, route: string): string {
  const origin = typeof window === 'undefined' ? '' : window.location.origin
  const routePart = route.trim() || '{route}'
  return template.replace(/\{origin\}/g, origin).replace(/\{route\}/g, routePart)
}

export function RouteAddressField({
  id,
  label,
  labelClassName,
  value,
  onChange,
  template,
  placeholder,
  disabled,
  invalid,
  error,
  editHint,
}: {
  id: string
  label: string
  labelClassName?: string
  value: string
  onChange: (value: string) => void
  /** 完整地址模板，如 `{origin}/{route}/v1` 或 `{origin}/mcp/{route}`。 */
  template: string
  placeholder?: string
  disabled?: boolean
  invalid?: boolean
  error?: string
  editHint?: string
}) {
  const previewId = `${id}-preview`
  const errorId = `${id}-error`
  const hintId = `${id}-edit-hint`
  const describedBy = [
    previewId,
    error ? errorId : null,
    editHint ? hintId : null,
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div className='grid gap-2'>
      <Label htmlFor={id} className={labelClassName}>
        {label}
      </Label>
      <Input
        id={id}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {error ? (
        <p id={errorId} className='text-xs text-destructive'>
          {error}
        </p>
      ) : null}
      <p id={previewId} className='break-all font-mono text-xs text-muted-foreground'>
        {routeAddressPreview(template, value)}
      </p>
      {editHint ? (
        <p id={hintId} className='text-xs text-muted-foreground'>
          {editHint}
        </p>
      ) : null}
    </div>
  )
}
