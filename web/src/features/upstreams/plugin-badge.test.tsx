import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import {
  PluginState,
  PluginStatusSchema,
  type PluginStatus,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { PluginStatusBadge } from '@/features/upstreams/plugin-badge'
import { render } from '@testing-library/react'
// 徽章用 useTranslation 取文案：直接引全局 i18n 实例（initReactI18next 已挂）。
import '@/lib/i18n'

/**
 * 插件徽章只回答一个问题：这个平台还能不能接请求。因此只有两档会画徽章 ——
 * failed（红色，why 原话）与缺 forward（黄色）。缺 quota / catalogRefresh / job
 * 是「这个平台不提供那种能力」，不是故障，一率不渲染。
 */
function plugin(fields: Partial<PluginStatus> = {}): PluginStatus {
  return create(PluginStatusSchema, {
    id: 'p1',
    registered: [],
    missing: [],
    state: PluginState.ACTIVE,
    why: '',
    ...fields,
  })
}

describe('插件状态徽章', () => {
  it('缺 forward（哪怕还缺别的）：不渲染徽章', () => {
    const { container } = render(
      <PluginStatusBadge plugin={plugin({ missing: ['kind', 'forward', 'models'] })} />
    )

    expect(container.textContent).toBe('')
  })

  it('只缺 quota / catalogRefresh / job：不渲染徽章', () => {
    const { container } = render(
      <PluginStatusBadge
        plugin={plugin({ missing: ['quota', 'catalogRefresh', 'job'] })}
      />
    )

    expect(container.textContent).toBe('')
  })

  it('failed：红标，显示后端 why 原话', () => {
    render(
      <PluginStatusBadge
        plugin={plugin({ state: PluginState.FAILED, why: 'apply 被拒：缺函数' })}
      />
    )

    const badge = screen.getByText('apply 被拒：缺函数')
    expect(badge.className).toContain('destructive')
  })

  it('failed 且 why 为空：红标，用兜底文案', () => {
    render(<PluginStatusBadge plugin={plugin({ state: PluginState.FAILED, why: '' })} />)

    const badge = screen.getByText('插件加载失败')
    expect(badge.className).toContain('destructive')
  })

  it('failed 且缺 forward：只说 failed，不降级成缺转发的提示', () => {
    render(
      <PluginStatusBadge
        plugin={plugin({
          state: PluginState.FAILED,
          why: 'apply 被拒：缺函数',
          missing: ['forward', 'quota'],
        })}
      />
    )

    const badge = screen.getByText('apply 被拒：缺函数')
    expect(badge.className).toContain('destructive')
  })
})
