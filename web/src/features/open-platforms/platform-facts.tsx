import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { formatLocalMoment } from '@/lib/format'
import i18n from '@/lib/i18n'

/** 刚拉回来的时间窗：这段时间内更新时间说「刚才」，不报钟点。 */
const JUST_NOW_MS = 60_000

/** 更新时间一格的文字：一分钟内是「刚才」，其余照原来的本地时刻格式。 */
function updatedAtText(value: bigint, now: number): string {
  const ms = Number(value)
  if (ms <= now && now - ms < JUST_NOW_MS) {
    return i18n.t('openPlatforms.modelsUpdatedJustNow')
  }
  return formatLocalMoment(value, now)
}

/**
 * 平台信息第二列的模型摘要：第一行模型数，第二行更新时间。
 *
 * 模型数与更新时间都由服务端给（Upstream 上的那两格）；没拉过（时刻是 0）时
 * 摆占位横线，不显示 0，也不显示 1970。刚拉取的一分钟内显示「刚才」。点击入口
 * 由外面包着这一块。
 */
export function OpenPlatformFacts({ upstream }: { upstream: Upstream }) {
  const count =
    upstream.modelCount > 0 ? upstream.modelCount : upstream.models.length
  const hasTime = upstream.modelsFetchedAtMs > 0n
  // 词典里是一整句；用占位符取出时刻单独上色。
  const slot = '\u0000'
  const [prefix, tail = ''] = i18n
    .t('openPlatforms.modelsUpdatedAt', {
      at: hasTime ? slot : '—',
    })
    .split(slot)
  return (
    <div className='grid gap-0.5 text-xs whitespace-normal text-muted-foreground'>
      <span className='font-medium text-foreground'>
        {i18n.t('openPlatforms.modelsCount', { count })}
      </span>
      <span className='text-xs text-muted-foreground'>
        {hasTime ? (
          <>
            {prefix}
            <span className='text-foreground'>
              {updatedAtText(upstream.modelsFetchedAtMs, Date.now())}
            </span>
            {tail}
          </>
        ) : (
          i18n.t('openPlatforms.modelsUpdatedAt', { at: '—' })
        )}
      </span>
    </div>
  )
}
