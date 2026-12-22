import { create } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  CatalogModelSchema,
  CredentialState,
  CredentialStatusSchema,
  ListModelsResponseSchema,
  ListPublishedModelsResponseSchema,
  ListUpstreamsResponseSchema,
  PublishedModelSchema,
  PublishedTargetSchema,
  ScheduleRuleSchema,
  UpstreamSchema,
  UpstreamState,
  type PublishedModel,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { ModelDialog, fromDraft, toDraft } from '@/features/models/model-dialog'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

function catalogClient() {
  return mockAdminClient({
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, {
        upstreams: [
          create(UpstreamSchema, {
            id: 'tokenrhythm',
            label: 'TokenRhythm',
            enabled: true,
            state: UpstreamState.READY,
            modelCount: 2,
            credential: create(CredentialStatusSchema, {
              status: CredentialState.AUTHENTICATED,
              kind: 'session',
            }),
          }),
        ],
      }),
    ListModels: () =>
      create(ListModelsResponseSchema, {
        models: ['glm-5.3-flash', 'neohorse-1-9b'].map((id) =>
          create(CatalogModelSchema, { id, displayName: id })
        ),
      }),
    ListPublishedModels: () =>
      create(ListPublishedModelsResponseSchema, {
        models: ['buddy-max', 'child-pool', 'night-pool'].map((id) =>
          create(PublishedModelSchema, { id, displayName: id })
        ),
      }),
  })
}

function directModel(strategy = 'fallback'): PublishedModel {
  return create(PublishedModelSchema, {
    id: 'buddy-max',
    displayName: 'buddy-max',
    enabled: true,
    strategy,
    targets: [
      create(PublishedTargetSchema, {
        groupName: 'tokenrhythm',
        upstreamModel: 'glm-5.3-flash',
        weight: 1,
        enabled: true,
      }),
    ],
  })
}

function renderDialog(model: PublishedModel, submitted: PublishedModel[]) {
  return renderWithClient({
    client: catalogClient(),
    children: (
      <ModelDialog
        open
        model={model}
        onOpenChange={() => {}}
        onSubmit={(saved) => submitted.push(saved)}
      />
    ),
  })
}

async function openTargets(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('tab', { name: /平台目标/ }))
}

async function pickStrategy(
  user: ReturnType<typeof userEvent.setup>,
  label: string
) {
  await user.click(screen.getByRole('tab', { name: /^基本/ }))
  await user.click(screen.getByRole('combobox', { name: '策略' }))
  await user.click(await screen.findByRole('option', { name: label }))
}

/** 把第 index 个目标切成嵌套，并选 list 里的主路由 id。 */
async function pickNested(
  user: ReturnType<typeof userEvent.setup>,
  targetIndex: number,
  modelId: string
) {
  await user.click(screen.getAllByRole('button', { name: '嵌套主路由' })[targetIndex])
  const combos = await screen.findAllByRole('combobox', {
    name: '嵌套主路由模型',
  })
  await user.click(combos[combos.length - 1])
  await user.click(await screen.findByRole('option', { name: modelId }))
}

describe('按时间段轮换策略', () => {
  it('切到按时间段轮换后出现规则与兜底，填完保存发出 scheduleRules 与 scheduleFallback', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel(), submitted)

    await pickStrategy(user, '按时间段轮换')
    await openTargets(user)

    expect(screen.getByText('时间段规则 1')).toBeInTheDocument()
    expect(screen.getByText('其他时间段兜底')).toBeInTheDocument()
    // 兜底还没选目标：保存灰着，并说清缺什么。
    expect(screen.getByText('其他时间段兜底还没选目标')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()

    // 星期多选：点周一，只有周一被选中。
    await user.click(screen.getByRole('button', { name: '周一' }))
    expect(screen.getByRole('button', { name: '周一' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getByRole('button', { name: '周二' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )

    // 规则目标与兜底都走嵌套主路由（第 1、2 个目标编辑器，主目标是第 0 个）。
    await pickNested(user, 1, 'child-pool')
    await pickNested(user, 2, 'night-pool')

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    const saved = submitted[0]
    expect(saved.strategy).toBe('schedule')
    expect(saved.scheduleRules).toHaveLength(1)
    expect(saved.scheduleRules[0].weekdays).toEqual([1])
    expect(saved.scheduleRules[0].start).toBe('09:00')
    expect(saved.scheduleRules[0].end).toBe('18:00')
    expect(saved.scheduleRules[0].target?.targetModel).toBe('child-pool')
    expect(saved.scheduleRules[0].target?.groupName).toBe('')
    expect(saved.scheduleFallback?.targetModel).toBe('night-pool')
  })

  it('加一条规则会出现第二条，开始时间等于结束时间时拦下保存', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel('schedule'), submitted)
    await openTargets(user)

    await user.click(screen.getByRole('button', { name: '加一条时间段规则' }))
    expect(screen.getByText('时间段规则 2')).toBeInTheDocument()

    fireEvent.change(screen.getAllByLabelText('开始时间')[0], {
      target: { value: '18:00' },
    })
    expect(screen.getByText('开始时间和结束时间不能相同')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '保存' }))
    expect(submitted).toEqual([])
  })

  it('schedule 模型读回再保存：星期、跨午夜时段、嵌套规则目标与兜底原样', () => {
    const model = create(PublishedModelSchema, {
      id: 'dn',
      displayName: 'dn',
      enabled: true,
      strategy: 'schedule',
      targets: [],
      scheduleRules: [
        create(ScheduleRuleSchema, {
          weekdays: [5, 1],
          start: '22:00',
          end: '02:00',
          target: create(PublishedTargetSchema, {
            targetModel: 'child-pool',
            weight: 1,
            enabled: true,
          }),
        }),
      ],
      scheduleFallback: create(PublishedTargetSchema, {
        groupName: 'tokenrhythm',
        upstreamModel: 'glm-5.3-flash',
        weight: 1,
        enabled: true,
      }),
    })

    const draft = toDraft(model)
    expect(draft.scheduleRules[0].weekdays).toEqual([5, 1])
    expect(draft.scheduleRules[0].target.kind).toBe('nested')
    expect(draft.scheduleFallback.kind).toBe('direct')

    const saved = fromDraft(draft)
    expect(saved.strategy).toBe('schedule')
    expect(saved.targets).toEqual([])
    expect(saved.scheduleRules[0].weekdays).toEqual([1, 5])
    expect(saved.scheduleRules[0].start).toBe('22:00')
    expect(saved.scheduleRules[0].end).toBe('02:00')
    expect(saved.scheduleRules[0].target?.targetModel).toBe('child-pool')
    expect(saved.scheduleFallback?.groupName).toBe('tokenrhythm')
    expect(saved.scheduleFallback?.upstreamModel).toBe('glm-5.3-flash')
    expect(saved.scheduleFallback?.targetModel).toBe('')
  })

  it('没切到 schedule 时保存不携带 schedule 配置', () => {
    const draft = toDraft(directModel('fallback'))
    draft.scheduleRules = [
      {
        uid: 'rule-x',
        weekdays: [1],
        start: '09:00',
        end: '18:00',
        target: {
          kind: 'direct',
          groupName: 'tokenrhythm',
          upstreamModel: 'glm-5.3-flash',
          targetModel: '',
        },
      },
    ]
    draft.scheduleFallback = {
      kind: 'direct',
      groupName: 'tokenrhythm',
      upstreamModel: 'glm-5.3-flash',
      targetModel: '',
    }
    const saved = fromDraft(draft)
    expect(saved.strategy).toBe('fallback')
    expect(saved.scheduleRules).toEqual([])
    expect(saved.scheduleFallback).toBeUndefined()
  })
})

describe('嵌套主路由目标', () => {
  it('主目标切成嵌套后写入 targetModel，不带平台组与上游模型，候选排除当前模型自己', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel(), submitted)
    await openTargets(user)

    await user.click(screen.getByRole('button', { name: '嵌套主路由' }))
    expect(
      screen.getByText(/后端保存时会校验是否成环/)
    ).toBeInTheDocument()

    const picker = await screen.findByRole('combobox', {
      name: '嵌套主路由模型',
    })
    await user.click(picker)
    expect(
      await screen.findByRole('option', { name: 'child-pool' })
    ).toBeInTheDocument()
    // 当前模型自己（buddy-max）不在候选里。
    expect(screen.queryByRole('option', { name: 'buddy-max' })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'child-pool' }))

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0].targets).toHaveLength(1)
    expect(submitted[0].targets[0].targetModel).toBe('child-pool')
    expect(submitted[0].targets[0].groupName).toBe('')
    expect(submitted[0].targets[0].upstreamModel).toBe('')
  })

  it('嵌套目标读回再保存保持 targetModel', () => {
    const model = create(PublishedModelSchema, {
      id: 'wrap',
      displayName: 'wrap',
      enabled: true,
      strategy: 'single',
      targets: [
        create(PublishedTargetSchema, {
          targetModel: 'child-pool',
          weight: 1,
          enabled: true,
        }),
      ],
    })
    const draft = toDraft(model)
    expect(draft.targets[0].kind).toBe('nested')
    expect(draft.targets[0].targetModel).toBe('child-pool')

    const saved = fromDraft(draft)
    expect(saved.targets[0].targetModel).toBe('child-pool')
    expect(saved.targets[0].groupName).toBe('')
    expect(saved.targets[0].upstreamModel).toBe('')
  })
})
