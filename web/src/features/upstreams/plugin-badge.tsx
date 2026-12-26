import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { PluginState, type PluginStatus } from '@/gen/agentfacade/admin/v1/admin_pb'
import { Badge } from '@/components/ui/badge'

/**
 * 插件徽章只在插件 apply 失败时出现：显示后端 why 原话（空则兜底文案）。
 * 缺 forward / quota / catalogRefresh / job 之类都不出声 —— 缺项清单本身不是
 * 故障，也不该让平台行常年挂着提示。
 */

/** 徽章上的那句话；不需要出声时返回 null。 */
export function pluginStatusLabel(
  plugin: PluginStatus,
  t: TFunction
): string | null {
  if (plugin.state !== PluginState.FAILED) return null
  return plugin.why !== '' ? plugin.why : t('upstreams.pluginFailed')
}

/** 缺件明细（十项名字）放 tooltip，不塞进徽章正文。 */
function pluginTitle(plugin: PluginStatus): string | undefined {
  if (plugin.missing.length === 0) return undefined
  return plugin.missing.join(', ')
}

/** 平台插件的状态徽章：只在加载失败时出现，其余不渲染。 */
export function PluginStatusBadge({
  plugin,
  className,
}: {
  plugin: PluginStatus
  className?: string
}) {
  const { t } = useTranslation()
  const label = pluginStatusLabel(plugin, t)
  if (label === null) return null
  return (
    <Badge variant='destructive' title={pluginTitle(plugin)} className={className}>
      {label}
    </Badge>
  )
}
