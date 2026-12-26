import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  TokenPlanSchema,
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  type UpstreamQuota,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { QuotaSummary } from '@/features/balance/quota'
import i18n from '@/lib/i18n'

function quotaWithWindows(count: number): UpstreamQuota {
  return create(UpstreamQuotaSchema, {
    tokenPlan: create(TokenPlanSchema, {
      windows: Array.from({ length: count }, (_, index) =>
        create(TokenPlanWindowSchema, {
          kind: '',
          label: `窗口${index + 1}`,
          remainingPercent: 80 - index,
        })
      ),
    }),
  })
}

const SLOT_CLASS = 'min-h-[calc(3*1rem+2*0.125rem)]'

describe('QuotaSummary 三行槽位', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
  })

  it.each([1, 2, 3])('%i 行额度也预留三行槽位', (count) => {
    const { container } = render(<QuotaSummary quota={quotaWithWindows(count)} />)
    const slot = container.firstElementChild as HTMLElement
    expect(slot.className).toContain(SLOT_CLASS)
    expect(slot.childElementCount).toBe(count)
    for (let index = 1; index <= count; index += 1) {
      expect(screen.getByText(`窗口${index}`)).toBeInTheDocument()
    }
  })

  it('四行不裁切：第四行照常显示，容器没有高度上限', () => {
    const { container } = render(<QuotaSummary quota={quotaWithWindows(4)} />)
    const slot = container.firstElementChild as HTMLElement
    expect(slot.className).toContain(SLOT_CLASS)
    expect(slot.className).not.toContain('max-h-')
    expect(slot.className).not.toContain('overflow-hidden')
    expect(slot.childElementCount).toBe(4)
    expect(screen.getByText('窗口4')).toBeInTheDocument()
  })

  it('没有额度行时同样占住三行槽位', () => {
    const { container } = render(<QuotaSummary quota={undefined} />)
    const slot = container.firstElementChild as HTMLElement
    expect(slot.className).toContain(SLOT_CLASS)
    expect(slot).toHaveTextContent('—')
  })
})
