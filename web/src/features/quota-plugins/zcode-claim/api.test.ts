import { describe, expect, it } from 'vitest'
import {
  parseClaimManual,
  parseClaimStatus,
} from '@/features/quota-plugins/zcode-claim/api'

const statusJson = JSON.stringify({
  ok: true,
  message: '',
  claimable: true,
  offers: [
    {
      id: 'camp-1/plan-1',
      title: '周积分包',
      priority: 10,
      claimed: false,
      offer: { planId: 'plan-1', campaignId: 'camp-1' },
    },
  ],
  captcha: {
    provider: 'aliyun-traceless',
    params: {
      scriptUrl: 'https://example.com/AliyunCaptcha.js',
      sceneId: 'scene-TESTONLY',
      prefix: 'prefix-TESTONLY',
      region: 'cn',
      language: 'cn',
    },
  },
})

describe('parseClaimStatus', () => {
  it('合法回包解析出投放与验证码配置', () => {
    const out = parseClaimStatus(statusJson)
    expect(out.ok).toBe(true)
    expect(out.claimable).toBe(true)
    expect(out.offers).toHaveLength(1)
    expect(out.offers[0].offer).toEqual({ planId: 'plan-1', campaignId: 'camp-1' })
    expect(out.captcha.provider).toBe('aliyun-traceless')
    expect(out.captcha.params.scriptUrl).toContain('example.com')
  })

  it.each(['', 'not json', '[]', '"x"', '42', 'null'])(
    '坏回包 %j 抛错，不冒充空状态',
    (bad) => {
      expect(() => parseClaimStatus(bad)).toThrow(/invalid zcode claim response/)
    }
  )

  it('字段类型不对抛错', () => {
    expect(() =>
      parseClaimStatus(JSON.stringify({ ok: 'yes' }))
    ).toThrow(/invalid zcode claim response/)
    expect(() =>
      parseClaimStatus(JSON.stringify({ ok: true, offers: {} }))
    ).toThrow(/invalid zcode claim response/)
    expect(() =>
      parseClaimStatus(
        JSON.stringify({ ok: true, offers: [{ id: 1, offer: { planId: 'p', campaignId: 'c' } }] })
      )
    ).toThrow(/invalid zcode claim response/)
  })

  it('缺字段按默认空值：ok=false、无投放、无验证码配置', () => {
    const out = parseClaimStatus('{}')
    expect(out.ok).toBe(false)
    expect(out.offers).toEqual([])
    expect(out.captcha.provider).toBe('')
    expect(out.captcha.params.scriptUrl).toBe('')
  })
})

describe('parseClaimManual', () => {
  it('合法回包解析出 outcome 与各字段', () => {
    const out = parseClaimManual(
      JSON.stringify({
        ok: true,
        outcome: 'claimed',
        message: '领到了',
        title: '活动包',
        effectiveAtMs: 1797379200000,
        upstreamMessage: '',
      })
    )
    expect(out.outcome).toBe('claimed')
    expect(out.title).toBe('活动包')
    expect(out.effectiveAtMs).toBe(1797379200000)
  })

  it('不认识的 outcome 原样透传，文案层再落未知', () => {
    const out = parseClaimManual(
      JSON.stringify({ ok: false, outcome: 'brand_new', message: 'm' })
    )
    expect(out.outcome).toBe('brand_new')
    expect(out.effectiveAtMs).toBeNull()
  })

  it.each(['', 'nope', '[]', '{"ok":1}'])('坏回包 %j 抛错', (bad) => {
    expect(() => parseClaimManual(bad)).toThrow(/invalid zcode claim response/)
  })
})
