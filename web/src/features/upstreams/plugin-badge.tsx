import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { PluginStatus } from '@/gen/agentfacade/admin/v1/admin_pb'
import { Badge } from '@/components/ui/badge'

/**
 * 插件徽章只回答一个问题：这个平台还能不能接请求。
 *
 * 因此只有两种情况出声，其余什么都不显示：
 *
 * - failed：插件 apply 就炸了，显示后端 why 原话（空则兜底文案）；
 * - 缺 forward：缺了它请求就转发不出去，这是真警告。
 *
 * 缺 quota / catalogRefresh / job 之类不是故障，而是「这个平台不提供那种能力」：
 * 登记表里眼下没有任何插件十项全齐，按缺项点数会让每个平台常年挂黄标，用户很快就
 * 学会无视它，真警告（没给转发）也跟着被稀释。额度插件有没有，已经由
 * quota_plugin_id 那一格单独说，不用在这里重复。
 *
 * failed 优先于缺 forward：apply 都失败了，说 failed 的原话比猜哪一项缺更有用。
 */

/** 徽章上的那句话；不需要出声时返回 null。 */
export function pluginStatusLabel(
  plugin: PluginStatus,
  t: TFunction
): string | null {
  if (plugin.state === 'failed') {
    return plugin.why !== '' ? plugin.why : t('upstreams.pluginFailed')
  }
  if (plugin.missing.includes('forward')) {
    return t('upstreams.pluginNoForward')
  }
  return null
}

/** 失败红，缺转发黄；其余不渲染徽章。 */
export function pluginStatusVariant(
  plugin: PluginStatus
): 'destructive' | 'outline' {
  return plugin.state === 'failed' ? 'destructive' : 'outline'
}

/** 缺转发用淡黄，跟额度冷却那一档同一个颜色语言：补齐就好，不是账号坏了。 */
export function pluginStatusClass(plugin: PluginStatus): string {
  if (plugin.state === 'failed') return ''
  return 'border-amber-500/60 text-amber-700 dark:text-amber-300'
}

/** 缺件明细（十项名字）放 tooltip，不塞进徽章正文。 */
function pluginTitle(plugin: PluginStatus): string | undefined {
  if (plugin.missing.length === 0) return undefined
  return plugin.missing.join(', ')
}

/** 平台插件的状态徽章：只在「接不了请求」与「加载失败」时出现，其余不渲染。 */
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
    <Badge
      variant={pluginStatusVariant(plugin)}
      title={pluginTitle(plugin)}
      className={[pluginStatusClass(plugin), className]
        .filter(Boolean)
        .join(' ')}
    >
      {label}
    </Badge>
  )
}
