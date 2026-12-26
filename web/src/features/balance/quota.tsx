import { useTranslation } from 'react-i18next'
import type {
  UpstreamQuota,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalanceLotsTable } from '@/features/balance/balance-lots'
import { formatQuotaAmount } from '@/features/balance/platform-quotas'
import { TokenPlanPanel, windowTitle } from '@/features/balance/token-plan'
import { formatDate, formatLocalMoment } from '@/lib/format'
import i18n from '@/lib/i18n'
import type { zh } from '@/lib/i18n/catalogs/zh'
import { cn } from '@/lib/utils'

/**
 * 两样额度，各是各的。
 *
 *   套餐额度  按窗口的百分比（MiniMax 的 coding plan）。
 *   余额      数值面：钱（中转站）或积分（Qoder、WorkBuddy、SenseNova），
 *             unit 说清是哪种。
 *
 * **不能相加**：单位不同，加出来的数没有意义。
 *
 * 显示的规矩：有套餐额度就显示套餐额度；余额有就另外显示。
 */
const QUOTA_LABELS = {
  tokenPlan: 'balance.labelTokenPlan',
  balance: 'balance.labelBalance',
} as const satisfies Record<string, keyof typeof zh>

type QuotaLine = {
  label: string
  value: string
}

/**
 * 这个额度里有没有东西可说。
 *
 * 没有就是「不知道」，不是 0：地址对不上插件、登记表没到手、快照里没这一份，
 * 三种都到这里来。面板拿它判「显示未知」还是「显示它算出来的值」。
 */
export function hasQuota(quota?: UpstreamQuota): boolean {
  if (!quota) return false
  if ((quota.tokenPlan?.windows?.length ?? 0) > 0) return true
  return Boolean(quota.balance)
}

/**
 * 服务端给的结论（`ok` 之外）在面板上各写一句。
 *
 * 状态名在这一层定死：面板只看结构化 `quotaState`，不展示插件自由文本。
 * 这样「没钱」「账号不能用」「凭据被拒」各有各的一句，不挤成同一句。
 *
 * 这里不限定有几种：服务端发什么就认得什么，认不出的原样显示（见下面）。
 */
const QUOTA_STATE_LABELS = new Map<string, keyof typeof zh>([
  ['no_quota', 'balance.stateNoQuota'],
  ['blocked', 'balance.stateBlocked'],
  ['unauthorized', 'balance.stateUnauthorized'],
  ['rate_limited', 'balance.stateRateLimited'],
  ['missing', 'balance.stateMissing'],
  ['unknown', 'balance.stateUnknown'],
])

/**
 * 这一份额度没有数字时，那一句话；没有话要说就是 null。
 *
 * 三个 null 各有各的意思：
 *
 *   空串        这一份答复没有结论（没选插件、插件没登记、这一轮没问），整栏不显示
 *   ok          数字自己会说，不用再写一句
 *   不认得的值  原样搬上来 —— 认不出的状态也是一份结论，不能因此就藏起来
 *
 * 「什么时候恢复」只看 `recoverAtMs`：哪几种状态会带它是服务端定的，面板不另
 * 列一份名单（两份名单一旦不同步，面板会把服务端给的时刻藏掉）。
 */
export function quotaStateText(quota?: UpstreamQuota): string | null {
  const state = (quota?.quotaState ?? '').trim()
  if (!state || state === 'ok') return null
  // 服务端给的字符串可能是 `constructor`、`toString` 这类：查表要查自己的表，
  // 不能退到 Object 的原型上 —— 那样界面上会是一段函数体。
  const key = QUOTA_STATE_LABELS.get(state)
  // 认不出的状态是插件给的原话，原样透出，不包成键。
  const label = key ? i18n.t(key) : state
  const at = quota?.recoverAtMs ?? 0n
  const when = at > 0n
    ? i18n.t('balance.recoverAt', { time: formatLocalMoment(at) })
    : ''
  return `${label}${when}`
}

/**
 * 这个额度里有哪几样。
 *
 * 套餐额度的每个窗口各占一行 —— 挤成一行太长，表格里会顶出去。
 * 余额是另外一样，有就单独显示，跟套餐额度不叠加、不换算。
 */
function quotaLines(quota?: UpstreamQuota): QuotaLine[] {
  if (!quota) return []
  const lines: QuotaLine[] = []

  const windows = quota.tokenPlan?.windows ?? []
  if (windows.length > 0) {
    windows.forEach((window, index) => {
      lines.push({
        label: windowTitle(window.kind, window.label, index),
        value: i18n.t('balance.remainingShort', {
          value: `${window.remainingPercent}%`,
        }),
      })
    })
  }

  // 余额是另外一样，有就单独显示，不跟套餐额度加起来。
  if (quota.balance) {
    lines.push({
      label: i18n.t(QUOTA_LABELS.balance),
      value: formatQuotaAmount(quota.balance.available, quota.balance.unit),
    })
  }

  return lines
}

/**
 * 一行额度摘要。
 *
 * 表格里、上游列表里用这个：每样一行，标上名字，看得出单位不一样。
 *
 * 这里只给主额度：有套餐额度就显示套餐额度；余额有就另外一行。两样不叠加、
 * 不换算、不求和。
 */
export function QuotaSummary({
  quota,
  align = 'end',
}: {
  quota?: UpstreamQuota
  /** 靠右（表格里那一列）还是靠左（平台名下面那一段）。 */
  align?: 'start' | 'end'
}) {
  const lines = quotaLines(quota)
  // 固定预留三行额度槽位：一行两行的摘要不收缩，超过三行靠最小高度自然撑开不裁切。
  // text-xs 行高 1rem、行距 gap-0.5（0.125rem），三行共 3*1rem + 2*0.125rem。
  // 平台折叠行与账号额度列都走这里，行高才一致。
  if (lines.length === 0) {
    // 没有数字的时候说原因：额度用尽、平台说账号不能用、凭据被拒、被限流、
    // 还没填凭据、问不到 —— 各是一句，都不写成 0。
    return (
      <span className='grid min-h-[calc(3*1rem+2*0.125rem)] max-w-full content-start gap-0.5'>
        <span className='text-xs text-muted-foreground'>
          {quotaStateText(quota) ?? '—'}
        </span>
      </span>
    )
  }
  return (
    <span className='grid min-h-[calc(3*1rem+2*0.125rem)] max-w-full content-start gap-0.5'>
      {lines.map((line, index) => (
        <span
          key={`${line.label}-${index}`}
          className={cn(
            'flex flex-wrap items-baseline gap-x-1 text-xs',
            align === 'start' ? 'justify-start' : 'justify-end',
          )}
        >
          <span className='text-muted-foreground'>{line.label}</span>
          {/* 套餐额度那一行最长，窄列里要能折行，不能溢出到隔壁列去。 */}
          <span className='font-mono break-words' title={line.value}>
            {line.value}
          </span>
        </span>
      ))}
    </span>
  )
}

/**
 * 「暂无额度数据」这一行。
 *
 * 空额度不隐掉：它占着位置。说了什么就是不知道，不是「这个平台没有额度」：
 * 凭据被拒、没问到、没登录、还没数据，四种都到这里来。所以只说「暂无数据」。
 */
export function NoQuotaNotice() {
  const { t } = useTranslation()
  return (
    <p
      role='note'
      aria-label={t('balance.noQuotaData')}
      className='text-xs text-muted-foreground'
    >
      {t('balance.noQuotaData')}
    </p>
  )
}

/**
 * 账号的额度，按种类分开渲染。
 *
 * 套餐额度给窗口，余额给数值面（钱或积分，unit 说清是哪种）。两段各自独立：
 * 不换算，不求和。有哪样就渲染哪样，各自带自己的名字 —— 点数不会被写成钱，
 * 钱也不会被写成点数。真要有两样同时在（契约上它们是分开的字段），也是两段，
 * 不合并。
 */
export function QuotaDetail({ quota }: { quota: UpstreamQuota }) {
  const { t } = useTranslation()
  const windows = quota.tokenPlan?.windows ?? []
  const balance = quota.balance
  // 没有数字的那一份（用尽 / 不能用 / 问不到）在这里也说得清，不留一个空面板。
  const state = quotaStateText(quota)
  // 连一句话都没有：说「暂无额度数据」，不留白。
  const blank = !hasQuota(quota) && !state

  return (
    <div className='grid gap-6 px-6 pb-4'>
      {blank ? <NoQuotaNotice /> : null}
      {state ? <p className='text-sm font-medium'>{state}</p> : null}
      {windows.length > 0 ? (
        <section className='grid gap-2'>
          <p className='text-sm font-medium'>{t(QUOTA_LABELS.tokenPlan)}</p>
          <TokenPlanPanel windows={windows} />
        </section>
      ) : null}

      {balance ? (
        <section className='grid gap-3'>
          <p className='text-sm font-medium'>{t(QUOTA_LABELS.balance)}</p>
          <div className='flex flex-wrap gap-x-6 gap-y-1 text-sm'>
            <span>
              {t('balance.available')}{' '}
              <span className='font-mono'>
                {formatQuotaAmount(balance.available, balance.unit)}
              </span>
            </span>
            {/* 平台没报总额的时候不硬凑：总额和已用都是平台给的说法。 */}
            {balance.total > 0 ? (
              <>
                <span>
                  {t('balance.total')}{' '}
                  <span className='font-mono'>
                    {formatQuotaAmount(balance.total, balance.unit)}
                  </span>
                </span>
                <span>
                  {t('balance.used')}{' '}
                  <span className='font-mono'>
                    {formatQuotaAmount(balance.used, balance.unit)}
                  </span>
                </span>
              </>
            ) : null}
            <span>
              {t('balance.earliestExpiry')}{' '}
              <span className='font-mono'>{formatDate(balance.nextExpiryAt)}</span>
            </span>
          </div>
          {balance.note ? (
            <p className='text-xs text-muted-foreground'>{balance.note}</p>
          ) : null}
          <BalanceLotsTable lots={balance.lots} unit={balance.unit} />
        </section>
      ) : null}
    </div>
  )
}
