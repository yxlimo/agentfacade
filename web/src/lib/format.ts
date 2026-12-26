// 契约里的时间戳都是 Unix 毫秒（int64）。
//
// 网关这一侧全是 JS 的 Date.now()，只有名字里带 _sec 的两个是秒：
// GetSystemStatusResponse.uptime_sec 和 CredentialStatus.remaining_sec。
// 契约的注释里没写单位，这里跟网关对齐。
//
// locale 跟着面板语言走（i18n.language，zh-CN / en-US），签名不变。

import i18n from './i18n'

function locale(): string {
  return i18n.language === 'en' ? 'en-US' : 'zh-CN'
}

function dateTimeFormat(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function dateFormat(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
}

function numberFormat(): Intl.NumberFormat {
  return new Intl.NumberFormat(locale())
}

// 时刻与日期时刻：只到分钟，秒对签到这种事没有意义。
function localTimeFormat(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

function localMomentFormat(): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

function toNumber(value: bigint | number | undefined | null): number | null {
  if (value === undefined || value === null) return null
  const n = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(n) || n === 0) return null
  return n
}

export function formatDateTime(
  value: bigint | number | undefined | null
): string {
  const ms = toNumber(value)
  if (ms === null) return '—'
  return dateTimeFormat().format(new Date(ms))
}

export function formatDate(value: bigint | number | undefined | null): string {
  const ms = toNumber(value)
  if (ms === null) return '—'
  return dateFormat().format(new Date(ms))
}

/**
 * 离现在最近的那个时刻：今天的只写时刻，别的日子写上日期。
 *
 * 用浏览器自己的时区，不写死 UTC+8 —— 面板跑在谁那儿就按谁的时间显示。
 */
export function formatLocalMoment(
  value: bigint | number | undefined | null,
  now: number = Date.now()
): string {
  const ms = toNumber(value)
  if (ms === null) return '—'
  const date = new Date(ms)
  const today = new Date(now)
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  if (sameDay) {
    return i18n.t('common.todayTime', {
      time: localTimeFormat().format(date),
    })
  }
  return localMomentFormat().format(date)
}

export function formatCount(value: bigint | number | undefined | null): string {
  if (value === undefined || value === null) return '0'
  const n = typeof value === 'bigint' ? Number(value) : value
  return numberFormat().format(n)
}

/** 字节数：B / KB / MB。 */
export function formatBytes(value: bigint | number | undefined | null): string {
  if (value === undefined || value === null) return '0 B'
  const n = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(n)) return '0 B'
  const abs = Math.abs(n)
  if (abs < 1024) return `${numberFormat().format(Math.round(n))} B`
  if (abs < 1024 * 1024) return `${trim(n / 1024)} KB`
  return `${trim(n / (1024 * 1024))} MB`
}

/**
 * 一个大数，缩写成 K / M / B。
 *
 * 用量页上的 token 数动辄几十万、几百万，写全了没人看。一万以下照原样写，
 * 往上就留一位小数：1.2K、3.4M、5.6B。
 */
export function formatCompact(
  value: bigint | number | undefined | null
): string {
  if (value === undefined || value === null) return '0'
  const n = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(n)) return '0'
  const abs = Math.abs(n)
  if (abs < 1000) return numberFormat().format(n)
  // The unit is separated by a space: in a small font "1.4B" is read as
  // "1.48" at a glance, and a space makes the unit a unit.
  if (abs < 1_000_000) return `${trim(n / 1000)} K`
  if (abs < 1_000_000_000) return `${trim(n / 1_000_000)} M`
  return `${trim(n / 1_000_000_000)} B`
}

/** 缩放之后的小数：整数不带小数点，一位的保留一位。 */
function trim(n: number): string {
  const rounded = Math.round(n * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}
/**
 * token 上限的数：上下文窗口与最大输出。
 *
 * 面板只留 K / M 两个单位，小数直接丢掉（128000 → 128K，1000000 → 1M）：
 * 这两个数是对外的规格，写成 1.5K 反而看不清量级。0 与没有值都写 0。
 */
export function formatTokenCount(
  value: bigint | number | undefined | null
): string {
  if (value === undefined || value === null) return '0'
  const n = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(n)) return '0'
  const abs = Math.abs(n)
  if (abs < 1000) return String(Math.trunc(n))
  if (abs < 1_000_000) return `${Math.trunc(n / 1000)}K`
  return `${Math.trunc(n / 1_000_000)}M`
}

/**
 * 钱，带币种。
 *
 * 余额不一定是人民币：是 CNY 就写 ¥，别的币种就把币种写出来。不猜汇率，
 * 也不换算 —— 换算出来的数是编的。
 */
export function formatMoney(
  value: number | undefined | null,
  currency?: string | null
): string {
  const code = (currency ?? '').trim().toUpperCase()
  if (value === undefined || value === null || !Number.isFinite(value)) {
    return code && code !== 'CNY' ? `${code} 0.00` : '¥0.00'
  }
  if (!code || code === 'CNY') return `¥${value.toFixed(2)}`
  return `${code} ${value.toFixed(2)}`
}

/**
 * 积分（点数）。
 *
 * 点数一般是整数，小数就保留两位。跟钱分开：点数不是钱，不加也不减。
 */
export function formatPoints(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) {
    return '0'
  }
  return Number.isInteger(value) ? numberFormat().format(value) : value.toFixed(2)
}

/** 时长（毫秒）。 */
export function formatMillis(value: bigint | number | undefined | null): string {
  if (value === undefined || value === null) return '—'
  const n = typeof value === 'bigint' ? Number(value) : value
  if (!Number.isFinite(n)) return '—'
  if (n < 1000) return i18n.t('common.ms', { n: Math.round(n) })
  if (n < 60_000)
    return i18n.t('common.sec', { n: (n / 1000).toFixed(1) })
  return i18n.t('common.minSec', {
    m: Math.floor(n / 60_000),
    s: Math.round((n % 60_000) / 1000),
  })
}

/**
 * 运行时长。
 *
 * uptime_sec 是秒 —— 契约里只有带 _sec 的两个字段是秒。
 */
export function formatUptime(seconds: bigint | number | undefined | null): string {
  const sec = toNumber(seconds)
  if (sec === null) return '—'
  const days = Math.floor(sec / 86_400)
  const hours = Math.floor((sec % 86_400) / 3600)
  const minutes = Math.floor((sec % 3600) / 60)
  if (days > 0) return i18n.t('common.days', { d: days, h: hours })
  if (hours > 0) return i18n.t('common.hours', { h: hours, m: minutes })
  return i18n.t('common.minutes', { m: minutes })
}

/**
 * 剩余天数。
 *
 * 平台用 2099-12-31 标记「永不过期」，那种批次这里给 null，
 * 由界面自己决定怎么显示（日期本身原样透出，不要翻译）。
 */
export function remainingDays(
  expiresAt: bigint | number | undefined | null,
  now: number = Date.now()
): number | null {
  const ms = toNumber(expiresAt)
  if (ms === null) return null
  if (ms <= now) return 0
  return Math.ceil((ms - now) / 86_400_000)
}

/** 远期批次（平台用 2099-12-31 标记）。 */
export function isFarFuture(
  expiresAt: bigint | number | undefined | null
): boolean {
  const ms = toNumber(expiresAt)
  if (ms === null) return false
  return ms >= Date.UTC(2099, 0, 1)
}

/** 倒计时（秒）。登录窗口、批次到期都用它。 */
export function formatCountdown(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0)
    return i18n.t('common.expired')
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes > 0) return i18n.t('common.minSec', { m: minutes, s: rest })
  return i18n.t('common.sec', { n: rest })
}
