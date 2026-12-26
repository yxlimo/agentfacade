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

/**
 * 把第 groupIndex 个目标编辑器的平台下拉切到「主路由」，
 * 再在第 nestedIndex 个主路由模型选择器里选 modelId。
 */
async function pickMainRouter(
  user: ReturnType<typeof userEvent.setup>,
  groupIndex: number,
  modelId: string,
  nestedIndex = groupIndex
) {
  const groups = await screen.findAllByRole('combobox', { name: '平台组' })
  await user.click(groups[groupIndex])
  await user.click(await screen.findByRole('option', { name: '主路由' }))
  const combos = await screen.findAllByRole('combobox', {
    name: '主路由模型',
  })
  await user.click(combos[nestedIndex])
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
    // schedule 不渲染主目标列表、加目标按钮与排序按钮
    expect(screen.queryByText('目标 1')).toBeNull()
    expect(screen.queryByRole('button', { name: '加一个目标' })).toBeNull()
    expect(screen.queryByRole('button', { name: '排序' })).toBeNull()
    expect(screen.queryByRole('button', { name: '嵌套主路由' })).toBeNull()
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

    // 规则目标与兜底都走主路由平台选项（schedule 时第 0、1 个目标编辑器）。
    await pickMainRouter(user, 0, 'child-pool')
    await pickMainRouter(user, 1, 'night-pool', 1)

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    const saved = submitted[0]
    expect(saved.strategy).toBe('schedule')
    expect(saved.targets).toEqual([])
    expect(saved.scheduleRules).toHaveLength(1)
    expect(saved.scheduleRules[0].weekdays).toEqual([1])
    expect(saved.scheduleRules[0].start).toBe('09:00')
    expect(saved.scheduleRules[0].end).toBe('18:00')
    expect(saved.scheduleRules[0].target?.targetModel).toBe('child-pool')
    expect(saved.scheduleRules[0].target?.groupName).toBe('')
    expect(saved.scheduleFallback?.targetModel).toBe('night-pool')
  })

  it('旧主目标重复也不拦 schedule 保存，保存 targets 为空，切回原策略旧主目标还在', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    const model = create(PublishedModelSchema, {
      id: 'buddy-max',
      displayName: 'buddy-max',
      enabled: true,
      strategy: 'fallback',
      targets: [
        create(PublishedTargetSchema, {
          groupName: 'tokenrhythm',
          upstreamModel: 'glm-5.3-flash',
          weight: 2,
          enabled: true,
        }),
        create(PublishedTargetSchema, {
          groupName: 'tokenrhythm',
          upstreamModel: 'glm-5.3-flash',
          weight: 1,
          enabled: true,
        }),
      ],
    })
    renderDialog(model, submitted)
    await pickStrategy(user, '按时间段轮换')
    await openTargets(user)
    expect(screen.queryByText('目标 1')).toBeNull()
    await pickMainRouter(user, 0, 'child-pool')
    await pickMainRouter(user, 1, 'night-pool', 1)
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0].strategy).toBe('schedule')
    expect(submitted[0].targets).toEqual([])

    // 切回 fallback：草稿里的旧主目标原样回显
    await pickStrategy(user, '依次回退')
    await openTargets(user)
    expect(screen.getByText('目标 1')).toBeInTheDocument()
    expect(screen.getByText('目标 2')).toBeInTheDocument()
    expect(
      screen.getAllByRole('combobox', { name: '平台组' })[0].textContent
    ).toContain('TokenRhythm')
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

  it('fromDraft 在 schedule 时永远丢弃草稿里的旧主目标，非 schedule 保持原样', () => {
    const draft = toDraft(directModel('fallback'))
    draft.strategy = 'schedule'
    expect(draft.targets).toHaveLength(1)
    expect(fromDraft(draft).targets).toEqual([])
    draft.strategy = 'fallback'
    const saved = fromDraft(draft)
    expect(saved.targets).toHaveLength(1)
    expect(saved.targets[0].groupName).toBe('tokenrhythm')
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

describe('主路由平台选项', () => {
  it('没有目标类型切换按钮，平台下拉选主路由后能选已发布模型并写 targetModel', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel(), submitted)
    await openTargets(user)

    expect(screen.queryByRole('button', { name: '嵌套主路由' })).toBeNull()
    expect(screen.queryByRole('button', { name: '平台直连' })).toBeNull()

    await pickMainRouter(user, 0, 'child-pool')
    expect(
      screen.getByText(/后端保存时会校验是否成环/)
    ).toBeInTheDocument()
    // 平台下拉当前显示的是主路由
    expect(
      screen.getAllByRole('combobox', { name: '平台组' })[0].textContent
    ).toContain('主路由')
    expect(
      screen.getByRole('combobox', { name: '主路由模型' }).textContent
    ).toContain('child-pool')

    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0].targets).toHaveLength(1)
    expect(submitted[0].targets[0].targetModel).toBe('child-pool')
    expect(submitted[0].targets[0].groupName).toBe('')
    expect(submitted[0].targets[0].upstreamModel).toBe('')
  })

  it('主路由候选排除当前模型自己', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel(), submitted)
    await openTargets(user)
    const groups = await screen.findAllByRole('combobox', { name: '平台组' })
    await user.click(groups[0])
    await user.click(await screen.findByRole('option', { name: '主路由' }))
    const picker = await screen.findByRole('combobox', {
      name: '主路由模型',
    })
    await user.click(picker)
    expect(
      await screen.findByRole('option', { name: 'child-pool' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'buddy-max' })).toBeNull()
  })

  it('普通平台路径不变：原直连目标直接保存仍带平台组与上游模型', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
    renderDialog(directModel(), submitted)
    await openTargets(user)
    expect(
      screen.getAllByRole('combobox', { name: '平台组' })[0].textContent
    ).toContain('TokenRhythm')
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0].targets[0].groupName).toBe('tokenrhythm')
    expect(submitted[0].targets[0].upstreamModel).toBe('glm-5.3-flash')
    expect(submitted[0].targets[0].targetModel).toBe('')
  })

  it('从主路由切回普通平台时清掉 targetModel', async () => {
    const user = userEvent.setup({ delay: null })
    const submitted: PublishedModel[] = []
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
    renderDialog(model, submitted)
    await openTargets(user)
    const groups = await screen.findAllByRole('combobox', { name: '平台组' })
    await user.click(groups[0])
    await user.click(
      await screen.findByRole('option', { name: /TokenRhythm/ })
    )
    // 切回平台后第二个选择器换回来选平台模型
    const modelPicker = await screen.findByRole('combobox', {
      name: '平台模型 id',
    })
    await user.click(modelPicker)
    await user.click(
      await screen.findByRole('option', { name: 'glm-5.3-flash' })
    )
    await user.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(submitted).toHaveLength(1))
    expect(submitted[0].targets[0].groupName).toBe('tokenrhythm')
    expect(submitted[0].targets[0].upstreamModel).toBe('glm-5.3-flash')
    expect(submitted[0].targets[0].targetModel).toBe('')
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
