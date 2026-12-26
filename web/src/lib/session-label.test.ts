import { describe, expect, it } from 'vitest'
import {
  abbreviateSessionId,
  sessionBucketLabel,
  sessionLabel,
  sessionTitleLabel,
} from '@/lib/session-label'

describe('abbreviateSessionId', () => {
  it('长 id 只留头尾，中间用 *** 省略', () => {
    expect(abbreviateSessionId('ses-long-id-1234567890abcdef')).toBe(
      'ses-lo***abcdef'
    )
  })

  it('短 id 原样显示，空值给空串', () => {
    expect(abbreviateSessionId('ses-1')).toBe('ses-1')
    expect(abbreviateSessionId('')).toBe('')
    expect(abbreviateSessionId(null)).toBe('')
  })
})

describe('sessionLabel', () => {
  it('有中文、空格和标点组成的会话名时显示名字而不是 id', () => {
    expect(sessionLabel('ses-1234567890abcdef', '修复 登录： session.name（测试）')).toBe(
      '修复 登录： session.name（测试）'
    )
  })

  it('名字两端有空白时只去掉两端空白', () => {
    expect(sessionLabel('ses-1', '  我的会话  ')).toBe('我的会话')
  })

  it('缺名时显示未命名会话加头尾省略的 id', () => {
    expect(sessionLabel('ses-1234567890abcdef', '')).toBe(
      '未命名会话 ses-12***abcdef'
    )
    expect(sessionLabel('ses-1234567890abcdef', undefined)).toBe(
      '未命名会话 ses-12***abcdef'
    )
    expect(sessionLabel('ses-1234567890abcdef', null)).toBe(
      '未命名会话 ses-12***abcdef'
    )
  })

  it('名字只有空白时回退未命名会话标签', () => {
    expect(sessionLabel('ses-1', '   ')).toBe('未命名会话 ses-1')
  })

  it('改名后用最新的名字', () => {
    expect(sessionLabel('ses-1', '旧名字')).toBe('旧名字')
    expect(sessionLabel('ses-1', '新名字')).toBe('新名字')
  })

  it('名字和 id 都没有时显示未命名会话', () => {
    expect(sessionLabel('', '')).toBe('未命名会话')
    expect(sessionLabel(undefined, undefined)).toBe('未命名会话')
    expect(sessionLabel(null, null)).toBe('未命名会话')
  })

  it('支持调用方传入的未命名文案', () => {
    expect(sessionLabel('ses-1', '', 'Untitled session')).toBe(
      'Untitled session ses-1'
    )
  })
})

describe('sessionTitleLabel', () => {
  const UNTITLED = '未命名会话'

  it('有标题时显示标题', () => {
    expect(sessionTitleLabel('ses-1', '会话甲', UNTITLED)).toBe('会话甲')
  })

  it('标题为空或只有空白时显示未命名会话加头尾省略的 id', () => {
    expect(sessionTitleLabel('ses-1', '', UNTITLED)).toBe('未命名会话 ses-1')
    expect(sessionTitleLabel('ses-long-id-1234567890abcdef', '   ', UNTITLED)).toBe(
      '未命名会话 ses-lo***abcdef'
    )
  })

  it('标题就等于 session id 时显示未命名会话加头尾省略的 id', () => {
    const longId = 'ses-long-id-1234567890abcdef'
    expect(sessionTitleLabel(longId, longId, UNTITLED)).toBe(
      '未命名会话 ses-lo***abcdef'
    )
  })
})

describe('sessionBucketLabel', () => {
  it('未命名会话 id 的桶显示未命名会话加头尾省略的 id', () => {
    expect(sessionBucketLabel('ses_e2etop3-s01')).toBe(
      '未命名会话 ses_e2***p3-s01'
    )
    expect(sessionBucketLabel('01a28e7b-06ca-7359-ac05-57c16f07ab10')).toBe(
      '未命名会话 01a28e***07ab10'
    )
  })

  it('名字、role、平台、模型、主路由与未知桶保持原样', () => {
    expect(sessionBucketLabel('主会话名字')).toBe('主会话名字')
    expect(sessionBucketLabel('reviewer')).toBe('reviewer')
    expect(sessionBucketLabel('qoder')).toBe('qoder')
    expect(sessionBucketLabel('qoder/glm-5')).toBe('qoder/glm-5')
    expect(sessionBucketLabel('e2e-route-alpha')).toBe('e2e-route-alpha')
    expect(sessionBucketLabel('未知')).toBe('未知')
  })
})
