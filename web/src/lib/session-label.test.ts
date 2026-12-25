import { describe, expect, it } from 'vitest'
import { sessionLabel, sessionTitleLabel } from '@/lib/session-label'

describe('sessionLabel', () => {
  it('有中文、空格和标点组成的会话名时显示名字而不是 id', () => {
    expect(sessionLabel('ses-1234567890abcdef', '修复 登录： session.name（测试）')).toBe(
      '修复 登录： session.name（测试）'
    )
  })

  it('名字两端有空白时只去掉两端空白', () => {
    expect(sessionLabel('ses-1', '  我的会话  ')).toBe('我的会话')
  })

  it('缺名时回退 session id', () => {
    expect(sessionLabel('ses-1234567890abcdef', '')).toBe('ses-1234567890abcdef')
    expect(sessionLabel('ses-1234567890abcdef', undefined)).toBe('ses-1234567890abcdef')
    expect(sessionLabel('ses-1234567890abcdef', null)).toBe('ses-1234567890abcdef')
  })

  it('名字只有空白时回退 session id', () => {
    expect(sessionLabel('ses-1', '   ')).toBe('ses-1')
  })

  it('改名后用最新的名字', () => {
    expect(sessionLabel('ses-1', '旧名字')).toBe('旧名字')
    expect(sessionLabel('ses-1', '新名字')).toBe('新名字')
  })

  it('名字和 id 都没有时显示占位符', () => {
    expect(sessionLabel('', '')).toBe('—')
    expect(sessionLabel(undefined, undefined)).toBe('—')
    expect(sessionLabel(null, null)).toBe('—')
  })
})

describe('sessionTitleLabel', () => {
  const UNTITLED = '未命名会话'

  it('有标题时显示标题', () => {
    expect(sessionTitleLabel('ses-1', '会话甲', UNTITLED)).toBe('会话甲')
  })

  it('标题为空或只有空白时显示未命名会话', () => {
    expect(sessionTitleLabel('ses-1', '', UNTITLED)).toBe(UNTITLED)
    expect(sessionTitleLabel('ses-1', '   ', UNTITLED)).toBe(UNTITLED)
  })

  it('标题就等于 session id 时显示未命名会话，不把 id 当主标题', () => {
    expect(
      sessionTitleLabel('ses-long-id-1234567890', 'ses-long-id-1234567890', UNTITLED)
    ).toBe(UNTITLED)
  })
})
