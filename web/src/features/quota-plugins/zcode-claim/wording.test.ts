import { describe, expect, it } from 'vitest'
import i18n from '@/lib/i18n'
import { wordingOf, wordingOfCaptcha } from '@/features/quota-plugins/zcode-claim/wording'
import type { ZcodeClaimManualOut } from '@/features/quota-plugins/zcode-claim/api'

function out(partial: Partial<ZcodeClaimManualOut>): ZcodeClaimManualOut {
  return {
    ok: false,
    outcome: '',
    message: '',
    title: '',
    effectiveAtMs: null,
    upstreamMessage: '',
    ...partial,
  }
}

describe('wordingOf', () => {
  it('claimed 带活动名与生效时刻', () => {
    const w = wordingOf(
      out({
        ok: true,
        outcome: 'claimed',
        title: '活动包',
        effectiveAtMs: new Date(2026, 0, 2, 13, 0).getTime(),
      }),
      i18n.t.bind(i18n)
    )
    expect(w.error).toBe(false)
    expect(w.text).toContain('已领到')
    expect(w.text).toContain('活动包')
    expect(w.text).toContain('13:00 生效')
  })

  it('claimed 没有活动名和时刻时只说领到了，不编细节', () => {
    const w = wordingOf(out({ ok: true, outcome: 'claimed' }), i18n.t.bind(i18n))
    expect(w.text).toBe('已领到')
    expect(w.error).toBe(false)
  })

  it('already / no_offer 不是错误', () => {
    expect(wordingOf(out({ outcome: 'already' }), i18n.t.bind(i18n)).error).toBe(false)
    expect(wordingOf(out({ outcome: 'no_offer' }), i18n.t.bind(i18n)).error).toBe(false)
  })

  it('captcha_rejected 是错误', () => {
    const w = wordingOf(out({ outcome: 'captcha_rejected' }), i18n.t.bind(i18n))
    expect(w.error).toBe(true)
    expect(w.text).toContain('验证码')
  })

  it('failed 带上游原话；没有原话只说失败', () => {
    const withMsg = wordingOf(
      out({ outcome: 'failed', upstreamMessage: '上游说配额不足' }),
      i18n.t.bind(i18n)
    )
    expect(withMsg.error).toBe(true)
    expect(withMsg.text).toContain('上游说配额不足')
    const plain = wordingOf(out({ outcome: 'failed' }), i18n.t.bind(i18n))
    expect(plain.text).toContain('领取失败')
  })

  it('不认识的 outcome 一律落结论未知，不冒充成功或失败', () => {
    const w = wordingOf(
      out({ outcome: 'something_new', message: '插件说的m' }),
      i18n.t.bind(i18n)
    )
    expect(w.error).toBe(false)
    expect(w.text).toContain('还不知道')
    expect(w.text).not.toContain('插件说的m')
  })

  it('空 outcome 同样落结论未知', () => {
    const w = wordingOf(out({ outcome: '' }), i18n.t.bind(i18n))
    expect(w.text).toContain('还不知道')
  })
})

describe('wordingOfCaptcha', () => {
  it('超时只说不知道，不说没通过', () => {
    const w = wordingOfCaptcha('timeout', i18n.t.bind(i18n))
    expect(w.error).toBe(false)
    expect(w.text).toContain('还不知道')
  })

  it('verification / device 落验证码没通过', () => {
    for (const stage of ['verification', 'device'] as const) {
      const w = wordingOfCaptcha(stage, i18n.t.bind(i18n))
      expect(w.error).toBe(true)
      expect(w.text).toContain('没能通过验证码')
    }
  })

  it('script / init 落各自的失败话', () => {
    expect(wordingOfCaptcha('script', i18n.t.bind(i18n)).text).toContain('验证码脚本')
    expect(wordingOfCaptcha('init', i18n.t.bind(i18n)).text).toContain('验证码没能启动')
  })
})
