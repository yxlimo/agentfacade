import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { UsageEventSchema } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UsageTable } from '@/features/usage/usage-table'

describe('用量明细列表', () => {
  it('不显示客户端列，也不显示报错文本', () => {
    render(
      <UsageTable
        data={[
          create(UsageEventSchema, {
            id: 1n,
            ts: 1700000000000n,
            upstreamId: 'qoder',
            model: 'glm-5.3',
            agent: 'pi',
            client: 'zcode',
            promptTokens: 10n,
            completionTokens: 20n,
            latencyMs: 120n,
            status: 'error',
            error: '上游返回了一个很长的报错正文',
          }),
        ]}
        search={{}}
        navigate={() => {}}
        upstreamOptions={[]}
        modelOptions={[]}
      />
    )

    expect(
      screen.queryByRole('columnheader', { name: '客户端' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('columnheader', { name: '模拟客户端' })
    ).not.toBeInTheDocument()
    expect(screen.queryByText('zcode')).not.toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Harness' })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Harness 名' })).toBeInTheDocument()
    expect(screen.getByText('error')).toBeInTheDocument()
    expect(screen.queryByText('上游返回了一个很长的报错正文')).not.toBeInTheDocument()
  })

  it('shows cached input and hit rate, hiding unavailable or zero hits', () => {
    const event = (id: bigint, promptTokens: bigint, cachedTokens: bigint) =>
      create(UsageEventSchema, {
        id,
        ts: 1700000000000n,
        upstreamId: 'qoder',
        model: 'glm-5.3',
        agent: 'pi',
        promptTokens,
        cachedTokens,
        latencyMs: 120n,
      })
    render(
      <UsageTable
        data={[
          event(1n, 12000n, 9000n),
          event(2n, 12000n, 0n),
          event(3n, 100n, 130n),
          event(4n, 0n, 5n),
          event(5n, 100n, 100n),
          event(6n, 3n, 1n),
        ]}
        search={{}}
        navigate={() => {}}
        upstreamOptions={[]}
        modelOptions={[]}
      />
    )

    const headers = screen.getAllByRole('columnheader')
    const index = headers.findIndex(
      (header) => header.textContent?.trim() === '缓存命中'
    )
    expect(index).toBeGreaterThanOrEqual(0)
    const cells = screen.getAllByRole('row').slice(1).map((row) => row.querySelectorAll('td')[index]?.textContent?.trim())
    expect(cells).toEqual(['9 K (75%)', '—', '—', '—', '100 (100%)', '1 (33%)'])
  })
})
