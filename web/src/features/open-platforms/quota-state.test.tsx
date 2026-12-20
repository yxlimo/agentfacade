import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  BalanceSummarySchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { OpenPlatformFacts } from '@/features/open-platforms/platform-facts'
import { formatLocalMoment } from '@/lib/format'

/**
 * 平台名字下面只写模型目录。
 *
 * 额度不在那里显示：账号表的额度列已经有 summary。即使服务端仍在平台行上
 * 带着 quota_plugin_id / quota 快照，也不往平台名字下面写任何额度文字。
 */
const FETCHED_AT = BigInt(Date.UTC(2026, 10, 3, 4, 0, 0))

function renderFacts(quota?: MessageInitShape<typeof UpstreamQuotaSchema>) {
  const upstream = create(UpstreamSchema, {
    id: 'opencode-go',
    label: 'OpenCode Go',
    kind: 'responses',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    pluginIds: ['opencode-go'],
    models: ['gpt-4o'],
    modelsFetchedAtMs: FETCHED_AT,
    quotaPluginId: 'opencode-go-console',
    quotaPluginLabel: 'OpenCode Go 额度插件',
    quota: quota === undefined ? undefined : create(UpstreamQuotaSchema, quota),
  })
  return render(<OpenPlatformFacts upstream={upstream} />)
}

describe('开放平台名字下面不显示额度', () => {
  it('只显示模型目录那一行', () => {
    renderFacts({
      quotaState: 'ok',
      balance: create(BalanceSummarySchema, {
        available: 1200,
        unit: 'credits',
        total: 2000,
        used: 800,
      }),
    })

    const at = formatLocalMoment(FETCHED_AT)
    const count = screen.getByText('1 个模型')
    expect(count).toBeInTheDocument()
    expect(count.className).toContain('text-foreground')
    const time = screen.getByText(at)
    expect(time).toBeInTheDocument()
    expect(time.className).toContain('text-foreground')
    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/额度|余额|套餐额度/)
    expect(text).not.toContain('OpenCode Go 额度插件')
    expect(text).not.toContain('1,200 点')
    expect(text).toContain('1 个模型')
    expect(text).toContain('更新时间：')
  })

  it('额度结论与插件原话也不显示', () => {
    renderFacts({
      quotaState: 'no_quota',
      message: '资源包已用尽',
    })

    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/额度用尽|剩 0|¥0|0 点/)
    expect(text).not.toContain('资源包已用尽')
    expect(text).not.toContain('OpenCode Go 额度插件')
  })

  it('额度快照缺失时也不显示插件名', () => {
    renderFacts()

    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/额度|未知/)
    expect(text).not.toContain('OpenCode Go 额度插件')
  })

  it('刚拉取过的更新时间显示「刚才」，不是钟点', () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0)
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const upstream = create(UpstreamSchema, {
        id: 'fresh',
        label: 'Fresh',
        models: ['a'],
        modelsFetchedAtMs: BigInt(now - 5_000),
      })
      render(<OpenPlatformFacts upstream={upstream} />)

      expect(screen.getByText('刚才')).toBeInTheDocument()
      expect(screen.getByText(/更新时间：/)).toHaveTextContent('更新时间：刚才')
    } finally {
      spy.mockRestore()
    }
  })
})
