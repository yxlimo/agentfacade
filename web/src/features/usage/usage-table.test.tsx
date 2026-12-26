import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  type UsageEvent,
  UsageEventSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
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

function renderTable(events: UsageEvent[]) {
  return render(
    <UsageTable
      data={events}
      search={{}}
      navigate={() => {}}
      upstreamOptions={[]}
      modelOptions={[]}
    />
  )
}

function usageEvent(
  overrides: Omit<Partial<UsageEvent>, '$typeName' | '$unknown'>
) {
  return create(UsageEventSchema, {
    ts: 1700000000000n,
    upstreamId: 'qoder',
    model: 'glm-5.3',
    promptTokens: 1n,
    completionTokens: 2n,
    latencyMs: 1n,
    status: 'ok',
    ...overrides,
  })
}

describe('用量明细的会话名显示', () => {
  it('会话名和上级会话名优先显示，session id 只放在 title 里', () => {
    renderTable([
      usageEvent({
        sessionId: 'ses-1234567890abcdefXYZ',
        sessionName: '修复 登录：主会话（测试）',
        parentSessionId: 'ses-parent-1234567890',
        parentSessionName: '父 会话：名字',
        agent: 'pi',
        agentName: 'reviewer',
      }),
    ])

    expect(screen.getByText('修复 登录：主会话（测试）')).toBeInTheDocument()
    expect(screen.getByText('修复 登录：主会话（测试）')).toHaveAttribute(
      'title',
      'ses-1234567890abcdefXYZ'
    )
    expect(screen.getByText('父 会话：名字')).toBeInTheDocument()
    expect(screen.getByText('父 会话：名字')).toHaveAttribute(
      'title',
      'ses-parent-1234567890'
    )
    // 不再拿截断 id 当主显示
    expect(screen.queryByText('ses-12…')).not.toBeInTheDocument()
    expect(screen.queryByText(/ses-1234567890abcdefXYZ/)).not.toBeInTheDocument()
  })

  it('子代理 role 用 agent_name，会话名不冒充 role', () => {
    renderTable([
      usageEvent({
        sessionId: 'ses-child-1',
        sessionName: '子任务标题',
        parentSessionId: 'ses-main-1',
        parentSessionName: '主会话标题',
        agent: 'pi',
        agentName: 'reviewer',
      }),
    ])

    expect(screen.getByText('reviewer')).toBeInTheDocument()
    expect(screen.getByText('子任务标题')).toBeInTheDocument()
    expect(screen.queryByText('pi')).not.toBeInTheDocument()
  })

  it('主代理行没有上级会话时显示主代理，agent 列显示 harness 名', () => {
    renderTable([
      usageEvent({
        sessionId: 'ses-main-1',
        sessionName: '主会话标题',
        agent: 'pi',
        agentName: 'coder-main',
      }),
    ])

    expect(screen.getByText('主代理')).toBeInTheDocument()
    expect(screen.getByText('pi')).toBeInTheDocument()
    // 主代理行 agentName 只是回退的会话名，不当 role 显示第二遍
    expect(screen.getAllByText('主会话标题')).toHaveLength(1)
  })

  it('缺会话名时显示未命名会话加头尾省略的 id', () => {
    renderTable([
      usageEvent({
        sessionId: 'ses-noname-1234567890',
        sessionName: '   ',
        parentSessionId: 'ses-parent-noname',
        parentSessionName: '',
        agent: 'pi',
      }),
    ])

    expect(screen.getByText('未命名会话 ses-no***567890')).toBeInTheDocument()
    expect(screen.getByText('未命名会话 ses-pa***noname')).toBeInTheDocument()
  })

  it('改名后重渲染显示最新会话名', () => {
    const first = renderTable([
      usageEvent({ sessionId: 'ses-1', sessionName: '旧名字', agent: 'pi' }),
    ])
    expect(screen.getByText('旧名字')).toBeInTheDocument()

    first.rerender(
      <UsageTable
        data={[usageEvent({ sessionId: 'ses-1', sessionName: '新名字', agent: 'pi' })]}
        search={{}}
        navigate={() => {}}
        upstreamOptions={[]}
        modelOptions={[]}
      />
    )

    expect(screen.getByText('新名字')).toBeInTheDocument()
    expect(screen.queryByText('旧名字')).not.toBeInTheDocument()
  })
})
