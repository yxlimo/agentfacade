import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { afterEach, describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import {
  ListPublishedModelsResponseSchema,
  PublishedModelSchema,
  PublishedTargetSchema,
  TargetBlocker,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { setLang } from '@/lib/i18n'
import { PublishedModelsPage } from '@/features/models/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

type TargetFields = Omit<
  MessageInitShape<typeof PublishedTargetSchema>,
  '$typeName' | '$unknown'
>

function target(blocker: TargetBlocker, fields: TargetFields = {}) {
  return create(PublishedTargetSchema, {
    groupName: 'g',
    upstreamModel: 'm',
    blocked: true,
    blocker,
    ...fields,
  })
}

function renderTargets(targets: ReturnType<typeof target>[]) {
  const client = mockAdminClient({
    ListPublishedModels: () =>
      create(ListPublishedModelsResponseSchema, {
        models: [
          create(PublishedModelSchema, {
            id: 'model',
            enabled: true,
            published: true,
            targets,
          }),
        ],
      }),
  })
  renderWithClient({ client, children: <PublishedModelsPage /> })
}

describe('模型目标不显示阻断文案', () => {
  afterEach(async () => {
    await setLang('zh')
    localStorage.removeItem('agentfacade.lang')
  })

  it('阻断目标只标红，不写阻断原因、恢复时间或停用文案', async () => {
    const cases: TargetBlocker[] = [
      TargetBlocker.UPSTREAM_DISABLED,
      TargetBlocker.NO_CREDENTIAL,
      TargetBlocker.CREDENTIAL_EXPIRED,
      TargetBlocker.CREDENTIAL_REJECTED,
      TargetBlocker.OUT_OF_CREDITS,
      TargetBlocker.COOLING,
      TargetBlocker.QUEUED,
      TargetBlocker.LOGGING_IN,
      TargetBlocker.UNKNOWN,
    ]
    renderTargets(
      cases.map((blocker, index) =>
        target(blocker, {
          upstreamModel: `m-${index}`,
          enabled: index === 0 ? false : true,
          recoversAtMs: 1793160000000n,
          blockerReason: 'refused',
        })
      )
    )

    for (let index = 0; index < cases.length; index++) {
      const name = await screen.findByText(`g / m-${index}`)
      expect(name.className).toContain('text-red-600')
      expect(name).not.toHaveAttribute('title')
    }
    expect(screen.queryByText(/额度用尽|冷却中|恢复|已停用|接不了/)).not.toBeInTheDocument()
    expect(screen.queryByTitle(/额度用尽|冷却中|恢复|已停用|接不了/)).not.toBeInTheDocument()
  })

  it('UNSPECIFIED 不标红，blocked=false 也不标红', async () => {
    renderTargets([
      target(TargetBlocker.UNSPECIFIED, {
        upstreamModel: 'unspecified',
        blocked: false,
      }),
      target(TargetBlocker.COOLING, {
        upstreamModel: 'unblocked',
        blocked: false,
      }),
    ])

    await screen.findByText('主路由当前公布 1 个（共 1 个）。')
    const unspecified = screen.getByText('g / unspecified')
    expect(unspecified.className).not.toContain('text-red-600')
    expect(unspecified).not.toHaveAttribute('title')
    const unblocked = screen.getByText('g / unblocked')
    expect(unblocked.className).not.toContain('text-red-600')
    expect(unblocked).not.toHaveAttribute('title')
    expect(screen.queryByText(/恢复|冷却中|接不了/)).not.toBeInTheDocument()
  })

  it('英文下也不出现阻断文案', async () => {
    await setLang('en')
    renderTargets([
      target(TargetBlocker.COOLING, {
        upstreamModel: 'cool',
        recoversAtMs: 1793160000000n,
        blockerReason: 'refused',
      }),
    ])

    const name = await screen.findByText('g / cool')
    expect(name.className).toContain('text-red-600')
    expect(name).not.toHaveAttribute('title')
    expect(screen.queryByText(/Cooling down|resumes|Unavailable/)).not.toBeInTheDocument()
  })
})
