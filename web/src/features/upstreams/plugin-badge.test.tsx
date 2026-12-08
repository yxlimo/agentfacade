import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import {
  PluginStatusSchema,
  type PluginStatus,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { PluginStatusBadge } from '@/features/upstreams/plugin-badge'
import { render } from '@testing-library/react'
// 徽章用 useTranslation 取文案：直接引全局 i18n 实例（initReactI18next 已挂）。
import '@/lib/i18n'

/**
 * 插件状态徽章的三态。插件状态是配置层的独立结论，由后端 PluginStatus 说，
 * 面板照着画，不自己拼。
 */
function plugin(
  fields: Partial<PluginStatus> = {}
): PluginStatus {
  return create(PluginStatusSchema, {
    id: 'p1',
    registered: [],
    missing: [],
    state: 'active',
    why: '',
    ...fields,
  })
}

describe('插件状态徽章', () => {
  it('就绪：灰标，写「插件就绪」', () => {
    render(<PluginStatusBadge plugin={plugin()} />)

    const badge = screen.getByText('插件就绪')
    expect(badge.className).not.toContain('amber')
    expect(badge.className).toContain('secondary')
  })

  it('缺 forward（哪怕还缺别的）：黄标，说「接不了请求：没给转发」，明细放 tooltip', () => {
    render(
      <PluginStatusBadge
        plugin={plugin({ missing: ['kind', 'forward', 'models'] })}
      />
    )

    const badge = screen.getByText('接不了请求：没给转发')
    expect(badge.className).toContain('amber')
    expect(badge.getAttribute('title')).toBe('kind, forward, models')
  })

  it('不缺 forward 只缺别的：黄标，写「缺少 N 项能力」', () => {
    render(
      <PluginStatusBadge plugin={plugin({ missing: ['models', 'claims'] })} />
    )

    const badge = screen.getByText('缺少 2 项能力')
    expect(badge.className).toContain('amber')
  })

  it('failed：红标，显示后端 why 原话', () => {
    render(
      <PluginStatusBadge
        plugin={plugin({ state: 'failed', why: 'apply 被拒：缺函数' })}
      />
    )

    const badge = screen.getByText('apply 被拒：缺函数')
    expect(badge.className).toContain('destructive')
  })
})
