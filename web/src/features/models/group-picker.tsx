import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import { useUpstreams } from '@/features/upstreams/api'
import { usePlugins } from '@/features/open-platforms/api'
import { platformVisibleFor } from '@/lib/server-data'
import {
  UPSTREAM_STATE_HINTS,
  isUpstreamReady,
} from '@/features/upstreams/state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { formatCount } from '@/lib/format'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 「主路由」不是平台：它只是界面里的哨兵，让平台下拉多出一个选项。
 * 选中它的目标存的是 targetModel，groupName 保持为空，这个值永不落库。
 */
export const MAIN_ROUTER_GROUP_VALUE = '__agentfacade_main_router__'

type GroupPickerProps = {
  /** 存的是组名（上游 id），跟契约里 PublishedTarget.groupName 一个形状。 */
  value: string
  onChange: (value: string) => void
  id?: string
}

/**
 * 一行里说什么。
 *
 * 能用的上游只说模型数；不能用的把原因带上（冷却中、额度用完……），
 * 免得看着是同一个东西却不知道差别在哪。没有模型时说清楚没有。
 */
function optionText(upstream: Upstream): string {
  const label = upstream.label || upstream.id
  const models =
    upstream.modelCount > 0
      ? i18n.t('models.optionModels', {
          count: formatCount(upstream.modelCount),
        })
      : i18n.t('models.optionNoModels')
  if (isUpstreamReady(upstream.state)) {
    return i18n.t('models.optionWithModels', { label, models })
  }
  const hint =
    UPSTREAM_STATE_HINTS[upstream.state] ?? i18n.t('models.optionUnavailable')
  return i18n.t('models.optionUnavailableWithModels', { label, hint, models })
}

/**
 * 上游组下拉。
 *
 * 全部上游都列出来，能用的排前面。不能用的也选得到 —— 已经不可用的目标
 * 有时就是要改（换掉它、去掉它），选不到就改不了。
 * 能不能接由后端说（Upstream.state），面板不自己推断。
 *
 * 显示的是给人看的名字（上游的 label）加一句模型数；存的是组名。
 */
export function GroupPicker({ value, onChange, id }: GroupPickerProps) {
  const { t } = useTranslation()
  const upstreams = useUpstreams()
  const plugins = usePlugins()
  // 插件平台在插件停用时不进下拉：与平台页共用同一条可见性判据。
  // 没有模型的普通平台照常列出（写着「没有模型」），选得到也改得掉。
  const all = useMemo(
    () =>
      (upstreams.data?.upstreams ?? []).filter((upstream) =>
        platformVisibleFor(upstream, plugins.data?.plugins ?? [])
      ),
    [upstreams.data, plugins.data]
  )
  const ordered = useMemo(() => {
    const ready = all.filter((u) => isUpstreamReady(u.state))
    const rest = all.filter((u) => !isUpstreamReady(u.state))
    return [...ready, ...rest]
  }, [all])

  // 草稿里的组现在指着一个上游：看它还能不能用。
  const isMainRouter = value === MAIN_ROUTER_GROUP_VALUE
  const selected = all.find((u) => u.id === value)
  // 草稿里的组指着的上游已经没了：留着它，用户看得见自己填的是啥，
  // 也方便换回去。主路由哨兵不是平台，不算缺失。
  const missing = !isMainRouter && value.trim() !== '' && selected === undefined

  if (upstreams.isPending) {
    return (
      <div className='grid gap-1'>
        <Select disabled value=''>
          <SelectTrigger id={id} className='w-full'>
            <SelectValue placeholder={t('models.groupLoading')} />
          </SelectTrigger>
        </Select>
      </div>
    )
  }

  return (
    <div className='grid gap-1'>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className='w-full'>
          <SelectValue placeholder={t('models.groupPlaceholder')} />
        </SelectTrigger>
        <SelectContent>
          {missing ? (
            <SelectItem value={value}>
              {value}{t('models.optionMissingSuffix')}
            </SelectItem>
          ) : null}
          <SelectItem value={MAIN_ROUTER_GROUP_VALUE}>
            {t('models.mainRouterOption')}
          </SelectItem>
          {ordered.map((upstream) => (
            <SelectItem
              key={upstream.id}
              value={upstream.id}
              className={
                isUpstreamReady(upstream.state)
                  ? undefined
                  : 'text-muted-foreground'
              }
            >
              {optionText(upstream)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {all.length === 0 ? (
        <p className='text-xs text-muted-foreground'>
          {t('models.groupNoPlatforms')}
        </p>
      ) : null}
      {missing ? (
        <p className='text-xs text-muted-foreground'>
          {t('models.groupMissing')}
        </p>
      ) : null}
    </div>
  )
}
