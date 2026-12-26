import { describe, expect, it } from 'vitest'
import {
  formatCompact,
  formatBytes,
  formatCount,
  formatDate,
  formatDateTime,
  formatLocalMoment,
  formatMillis,
  formatMoney,
  formatPoints,
  formatUptime,
  isFarFuture,
  remainingDays,
  formatTokenCount,
} from '@/lib/format'

/**
 * 大数缩写成 K / M / B。用量页上的 token 数动辄几百万，写全了没人看。
 */
describe('大数的写法', () => {
  it('一万以下照原样写', () => {
    expect(formatCompact(0)).toBe('0')
    expect(formatCompact(999)).toBe('999')
  })

  it('上千写成 K', () => {
    expect(formatCompact(1000)).toBe('1 K')
    expect(formatCompact(1500)).toBe('1.5 K')
    expect(formatCompact(12_345)).toBe('12.3 K')
  })

  it('上百万写成 M', () => {
    expect(formatCompact(1_000_000)).toBe('1 M')
    expect(formatCompact(2_500_000)).toBe('2.5 M')
    expect(formatCompact(5_187_487)).toBe('5.2 M')
  })

  it('上十亿写成 B', () => {
    expect(formatCompact(1_000_000_000)).toBe('1 B')
    expect(formatCompact(3_200_000_000)).toBe('3.2 B')
  })

  it('bigint 也一样', () => {
    expect(formatCompact(5_187_487n)).toBe('5.2 M')
  })

  it('没有值是 0', () => {
    expect(formatCompact(undefined)).toBe('0')
    expect(formatCompact(null)).toBe('0')
  })

  it('千分位那种写法还在', () => {
    expect(formatCount(12345)).toBe('12,345')
  })
})

/**
 * 上下文与输出上限：只留 K / M，小数向下丢。1000 以下照原样，0 与没值都是 0。
 */
describe('token 上限的数', () => {
  it('1000 以下照原样', () => {
    expect(formatTokenCount(0)).toBe('0')
    expect(formatTokenCount(999)).toBe('999')
  })

  it('上千写成 K，小数向下丢', () => {
    expect(formatTokenCount(1000)).toBe('1K')
    expect(formatTokenCount(128_000)).toBe('128K')
    expect(formatTokenCount(128_999)).toBe('128K')
    expect(formatTokenCount(999_999)).toBe('999K')
  })

  it('上百万写成 M，小数向下丢', () => {
    expect(formatTokenCount(1_000_000)).toBe('1M')
    expect(formatTokenCount(1_280_000)).toBe('1M')
    expect(formatTokenCount(12_345_678)).toBe('12M')
  })

  it('bigint 与负数的边界', () => {
    expect(formatTokenCount(200_000n)).toBe('200K')
    expect(formatTokenCount(-128_000)).toBe('-128K')
  })

  it('没有值是 0', () => {
    expect(formatTokenCount(undefined)).toBe('0')
    expect(formatTokenCount(null)).toBe('0')
  })
})

/**
 * 契约里的时间戳是 Unix 毫秒（网关那边是 Date.now()），只有名字里带
 * _sec 的两个是秒。这组用例把单位钉死，别让谁改。
 */
describe('时间的单位', () => {
  it('时间戳按毫秒算', () => {
    const ms = BigInt(Date.UTC(2026, 9, 22, 12, 0, 0))
    expect(formatDate(ms)).toContain('2026')
    expect(formatDate(ms)).toContain('10')
    expect(formatDate(ms)).not.toContain('58777')
    expect(formatDateTime(ms)).toContain('2026')
  })

  it('运行时长是秒', () => {
    expect(formatUptime(7200n)).toBe('2 小时 0 分钟')
    expect(formatUptime(90n)).toBe('1 分钟')
  })

  it('延时按毫秒算', () => {
    expect(formatMillis(500n)).toBe('500 毫秒')
    expect(formatMillis(1500n)).toBe('1.5 秒')
  })
  it('返回内容大小按字节写', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024)).toBe('1 KB')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(1024 * 1024)).toBe('1 MB')
  })

  it('2099-12-31 是「永不过期」，倒计时不给天数', () => {
    const never = BigInt(Date.UTC(2099, 11, 31))
    expect(isFarFuture(never)).toBe(true)
    expect(isFarFuture(BigInt(Date.UTC(2030, 0, 15)))).toBe(false)
    expect(remainingDays(BigInt(Date.UTC(2020, 0, 1)))).toBe(0)
  })

  it('没有值的时候给占位符', () => {
    expect(formatDate(0n)).toBe('—')
    expect(formatDateTime(undefined)).toBe('—')
    expect(formatUptime(0n)).toBe('—')
    expect(formatCount(undefined)).toBe('0')
  })
})

/**
 * 签到时间按本地时区显示：今天的只写时刻，别的日子写上日期。
 *
 * 用例里的日期都是本地时间构造的，所以不管机器在哪个时区都对得上。
 */
describe('本地时刻', () => {
  it('今天的写「今天 时刻」', () => {
    const now = new Date(2026, 0, 2, 12, 0, 0)
    const moment = new Date(2026, 0, 2, 9, 19, 0)
    const time = new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(moment)
    expect(formatLocalMoment(moment.getTime(), now.getTime())).toBe(
      `今天 ${time}`
    )
  })

  it('别的日子写上日期', () => {
    const now = new Date(2026, 0, 2, 12, 0, 0)
    const moment = new Date(2026, 0, 1, 9, 19, 0)
    const text = formatLocalMoment(moment.getTime(), now.getTime())
    expect(text).not.toContain('今天')
    expect(text).toContain('2026')
    expect(text).toMatch(/\d{2}:\d{2}/)
  })

  it('bigint 也一样', () => {
    const now = new Date(2026, 0, 2, 12, 0, 0)
    const moment = new Date(2026, 0, 2, 9, 19, 0)
    expect(formatLocalMoment(BigInt(moment.getTime()), now.getTime())).toBe(
      formatLocalMoment(moment.getTime(), now.getTime())
    )
  })

  it('没有值是占位符，0 也是', () => {
    expect(formatLocalMoment(undefined)).toBe('—')
    expect(formatLocalMoment(0)).toBe('—')
    expect(formatLocalMoment(0n)).toBe('—')
  })
})

/**
 * 钱和点数是两种单位：钱带 ¥，点数不带。
 *
 * 积分不是钱，界面上不能把点数写成 ¥，也不能拿点数去加余额。
 */
describe('钱和点数', () => {
  it('人民币写 ¥，别的币种把币种写出来', () => {
    expect(formatMoney(42.5, 'CNY')).toBe('¥42.50')
    expect(formatMoney(42.5, '')).toBe('¥42.50')
    expect(formatMoney(42.5, 'USD')).toBe('USD 42.50')
    // 不猜汇率，也不换算。
    expect(formatMoney(42.5, 'USD')).not.toContain('¥')
  })

  it('点数就是点数，不带 ¥', () => {
    expect(formatPoints(1200)).toBe('1,200')
    expect(formatPoints(12.5)).toBe('12.50')
    expect(formatPoints(undefined)).toBe('0')
    expect(formatPoints(1200)).not.toContain('¥')
  })
})
