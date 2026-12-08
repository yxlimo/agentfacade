import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { PluginStatus } from '@/gen/agentfacade/admin/v1/admin_pb'
import { Badge } from '@/components/ui/badge'

/**
 * 插件状态的文案：与「能不能接」（state）是两个独立结论，这里只说配置层。
 *
 * - failed：显示后端 apply 的原话（why），面板不自己编一句；
 * - 缺件：缺了 forward 就直说「接不了请求」，重点是它——缺了它请求就转发不出去；
 * - 全齐：插件就绪。
 */
export function pluginStatusLabel(
  plugin: PluginStatus,
  t: TFunction
): string {
  if (plugin.state === 'failed') {
    return plugin.why !== '' ? plugin.why : t('upstreams.pluginFailed')
  }
  if (plugin.missing.length > 0) {
    // forward 缺了请求就转发不出去，其余缺件都不挡这条路：优先说它。
    if (plugin.missing.includes('forward')) {
      return t('upstreams.pluginNoForward')
    }
    return t('upstreams.pluginMissingCount', { count: plugin.missing.length })
  }
  return t('upstreams.pluginReady')
}

/** 插件徽章的色调：失败红、缺件黄、就绪中性。 */
export function pluginStatusVariant(plugin: PluginStatus): 'destructive' | 'outline' | 'secondary' {
  if (plugin.state === 'failed') return 'destructive'
  if (plugin.missing.length > 0) return 'outline'
  return 'secondary'
}

/** 缺件用淡黄，跟额度冷却那一档同一个颜色语言：等补齐就好，不是账号坏了。 */
export function pluginStatusClass(plugin: PluginStatus): string {
  if (plugin.state === 'failed') return ''
  if (plugin.missing.length > 0) {
    return 'border-amber-500/60 text-amber-700 dark:text-amber-300'
  }
  return ''
}

/** 缺件明细（十项名字）放 tooltip，不塞进徽章正文。 */
function pluginTitle(plugin: PluginStatus): string | undefined {
  if (plugin.missing.length === 0) return undefined
  return plugin.missing.join(', ')
}

/** 平台插件的状态徽章：配置层的扩展点齐不齐，由后端 PluginStatus 说。 */
export function PluginStatusBadge({
  plugin,
  className,
}: {
  plugin: PluginStatus
  className?: string
}) {
  const { t } = useTranslation()
  return (
    <Badge
      variant={pluginStatusVariant(plugin)}
      title={pluginTitle(plugin)}
      className={[pluginStatusClass(plugin), className]
        .filter(Boolean)
        .join(' ')}
    >
      {pluginStatusLabel(plugin, t)}
    </Badge>
  )
}
