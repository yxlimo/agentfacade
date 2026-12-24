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
    expect(
      screen.queryByRole('columnheader', { name: 'Harness 名' })
    ).not.toBeInTheDocument()
    expect(screen.getByText('error')).toBeInTheDocument()
    expect(screen.queryByText('上游返回了一个很长的报错正文')).not.toBeInTheDocument()
  })
})
