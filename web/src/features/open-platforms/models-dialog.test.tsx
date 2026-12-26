import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  CatalogModelSchema,
  DeleteModelOverrideRequestSchema,
  DeleteModelOverrideResponseSchema,
  ListAccountsResponseSchema,
  ListCredentialsResponseSchema,
  ListModelOverridesResponseSchema,
  ListModelsResponseSchema,
  ListPlatformKindsResponseSchema,
  ListPluginsResponseSchema,
  ListPublishedModelsResponseSchema,
  ListUpstreamsResponseSchema,
  ModelBillingSchema,
  ModelOverrideSchema,
  PluginSchema,
  PluginState,
  SetModelOverridesRequestSchema,
  SetModelOverridesResponseSchema,
  UpstreamSchema,
  UpstreamState,
  UpdatePlatformResponseSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type {
  CatalogModel,
  ModelOverride,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { AdminClient } from '@/features/auth/client-provider'
import {
  PlatformModelsButton,
  PlatformModelsDialog,
} from '@/features/open-platforms/models-dialog'
import { UpstreamsPage } from '@/features/upstreams/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 保存那一单发出去的样子。 */
type SaveInput = MessageInitShape<typeof SetModelOverridesRequestSchema>
/** 删除那一单发出去的样子。 */
type DeleteInput = MessageInitShape<typeof DeleteModelOverrideRequestSchema>

/**
 * 一个模板平台。
 *
 * 目录在代码里，人写的元数据一样能覆盖它 —— 这一份不是开放平台专属的。
 */
const PLATFORM = create(UpstreamSchema, {
  id: 'workbuddy-cn',
  kind: 'workbuddy',
  label: 'WorkBuddy 中国区',
  bases: {
    responses: 'https://api.example.com/v1',
    messages: 'https://api.example.com/anthropic',
  },
  defaultProtocol: 'responses',
  state: UpstreamState.READY,
  accounts: [],
})

/**
 * 目录里的两个模型。
 *
 * 第一条的倍率是 0：给了 0 就是免费，格子该写 0。第二条没给倍率：那是不知道，
 * 格子空着。
 *
 * 两条的 thinking 不一样：第一条推理但不报档位（固定档位），第二条推理且报了两档
 * （档位可选）。
 */
function catalog(): CatalogModel[] {
  return [
    create(CatalogModelSchema, {
      id: 'glm-4.6',
      displayName: 'GLM-4.6',
      contextWindow: 200000,
      maxOutputTokens: 128000,
      reasoning: true,
      toolCall: true,
      credits: 0,
    }),
    create(CatalogModelSchema, {
      id: 'glm-4.5-air',
      displayName: 'GLM-4.5 Air',
      contextWindow: 128000,
      maxOutputTokens: 16384,
      reasoning: true,
      toolCall: true,
      effortOptions: ['low', 'high'],
    }),
  ]
}

/** 目录里报了三档的一个模型：勾选就是照它报的那几档摆。 */
function leveledCatalog(): CatalogModel[] {
  return [
    create(CatalogModelSchema, {
      id: 'glm-4.6-max',
      displayName: 'GLM-4.6 Max',
      contextWindow: 200000,
      reasoning: true,
      effortOptions: ['low', 'high', 'max'],
    }),
  ]
}

/** 一个假客户端：目录与人工那份按参数给，发出去的请求记在下面那几个数组里。 */
function client({
  models = catalog(),
  overrides = [],
  sent = [],
  deleted = [],
  save,
  listOverrides,
  deleteAnswer,
}: {
  models?: CatalogModel[]
  overrides?: ModelOverride[]
  sent?: SaveInput[]
  deleted?: DeleteInput[]
  /** 让保存那一次失败（这一族方法失败就是一次 Connect 错误）。 */
  save?: () => void
  /** 让删除那一次失败。 */
  deleteAnswer?: () => void
  /** 覆盖「人工那份」那一次请求（默认给上面那份）。 */
  listOverrides?: () => MessageInitShape<typeof ListModelOverridesResponseSchema>
}): AdminClient {
  return mockAdminClient({
    ListModels: () => create(ListModelsResponseSchema, { models }),
    ListModelOverrides: () =>
      listOverrides
        ? create(ListModelOverridesResponseSchema, listOverrides())
        : create(ListModelOverridesResponseSchema, { overrides }),
    SetModelOverrides: (input) => {
      sent.push(input)
      save?.()
      return create(SetModelOverridesResponseSchema)
    },
    DeleteModelOverride: (input) => {
      deleted.push(input)
      deleteAnswer?.()
      return create(DeleteModelOverrideResponseSchema)
    },
  })
}

/** 打开弹窗（直接渲染弹窗本身，卡片上那个入口见最后一条）。 */
function openDialog(
  admin: AdminClient,
  onOpenChange: (open: boolean) => void = () => {}
) {
  return renderWithClient({
    client: admin,
    children: (
      <PlatformModelsDialog
        open
        platform={PLATFORM}
        onOpenChange={onOpenChange}
      />
    ),
  })
}

function setup() {
  return userEvent.setup({ delay: null })
}

/** 目录与人工那两份都到手：上面那个下拉出来了。 */
async function ready(): Promise<HTMLElement> {
  return await screen.findByRole('combobox', { name: '模型 id' })
}

/** 上面那个下拉（它显示的就是当前选中的那条）。 */
function picker(): HTMLElement {
  return screen.getByRole('combobox', { name: '模型 id' })
}

/** 手填那一格：点了「新增模型」之后才换成它。 */
function manualBox(): HTMLInputElement {
  return screen.getByLabelText('模型 id') as HTMLInputElement
}

/** 某一格。选中那一条的几格是同一份，标签就是它们的名字。 */
function field(label: string): HTMLInputElement {
  return screen.getByLabelText(label) as HTMLInputElement
}

/** 那几格里的下拉框。 */
function selectOf(name: string): HTMLElement {
  return screen.getByRole('combobox', { name })
}

/** 打开上面那个下拉，拿到的就是它里面的每一项。 */
async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(picker())
  return await screen.findAllByRole('option')
}

/**
 * 下拉里列着的候选：这个平台现有的全部模型 id（目录里的与人加的都在）。
 *
 * 顺序就是列表的顺序：第一条就是打开时选中的那条。每一项的 `aria-label` 就是
 * 它的模型 id（「已改」那类标记不算进这个名字里）。
 */
async function candidates(
  user: ReturnType<typeof userEvent.setup>
): Promise<string[]> {
  const options = await openPicker(user)
  const ids = options.map((option) => option.getAttribute('aria-label') ?? '')
  await user.keyboard('{Escape}')
  return ids
}

/** 换成另一个模型：打开下拉，点那一条。 */
async function chooseModel(
  user: ReturnType<typeof userEvent.setup>,
  id: string
) {
  await openPicker(user)
  await user.click(await screen.findByRole('option', { name: id }))
}

/** 在某个下拉里选一项（下拉里的条目是 option）。 */
async function chooseOption(
  user: ReturnType<typeof userEvent.setup>,
  selectName: string,
  option: string
) {
  await user.click(selectOf(selectName))
  await user.click(await screen.findByRole('option', { name: option }))
}

const LEVEL_OPTIONS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** 「可选档位」那个下拉触发按钮。 */
function levelTrigger(): HTMLElement {
  return screen.getByRole('button', { name: '可选档位' })
}

/** 打开档位下拉，拿到里面列着的全部可选项（名字就是档位名）。 */
async function levelOptions(
  user: ReturnType<typeof userEvent.setup>
): Promise<string[]> {
  await user.click(levelTrigger())
  const items = await screen.findAllByRole('menuitemcheckbox')
  const names = items.map((item) => item.textContent?.trim() ?? '')
  await user.keyboard('{Escape}')
  return names
}

/** 现在选着的档位（下拉里 aria-checked=true 的那几项）。 */
async function pickedLevels(
  user: ReturnType<typeof userEvent.setup>
): Promise<string[]> {
  await user.click(levelTrigger())
  const items = await screen.findAllByRole('menuitemcheckbox')
  const picked = items
    .filter((item) => item.getAttribute('aria-checked') === 'true')
    .map((item) => item.textContent?.trim() ?? '')
  await user.keyboard('{Escape}')
  return picked
}

/** 在档位下拉里勾上或去掉一档。 */
async function toggleLevel(
  user: ReturnType<typeof userEvent.setup>,
  level: string
) {
  await user.click(levelTrigger())
  await user.click(
    await screen.findByRole('menuitemcheckbox', { name: level })
  )
  await user.keyboard('{Escape}')
}

function saveButton(): HTMLElement {
  return screen.getByRole('button', { name: '保存' })
}

/**
 * 发上去的第几条，只看那几格。
 *
 * protobuf 的消息会带一个 `$typeName`，而且没写的格根本不在对象里 —— 所以
 * 「有没有写这一格」就等价于「对象里有没有这个键」，这正是这里要判的。
 */
function sentOverride(
  input: SaveInput,
  index = 0
): Record<string, unknown> {
  const entry = input.overrides?.[index]
  if (!entry) throw new Error(`这一单里没有第 ${index} 条`)
  const copy: Record<string, unknown> = { ...entry }
  delete copy.$typeName
  return copy
}

/** 没碰的格：对象里不该出现这个键。 */
const UNTOUCHED_FIELDS = [
  'contextWindow',
  'maxOutputTokens',
  'reasoning',
  'toolCall',
  'credits',
] as const

/**
 * 发上去的那一条里「档位」这一格。
 *
 * 没写这一格 → `undefined`（沿用原来的档位）；写了空列表 → `[]`（明确不能选
 * 档）；写了几档 → 那几个。三种说法在线上分得开，这里也就分得开。
 */
function sentEffort(input: SaveInput, index = 0): string[] | undefined {
  const entry = input.overrides?.[index]
  if (!entry) throw new Error(`这一单里没有第 ${index} 条`)
  return entry.effortOptions?.levels
}

/** 某个输入框指向的那条错误。 */
function describedError(input: HTMLElement): HTMLElement {
  const id = input.getAttribute('aria-describedby')
  if (!id) throw new Error('这一格没有指着任何一条错误')
  const node = document.getElementById(id)
  if (!node) throw new Error(`找不到 id 为 ${id} 的那条错误`)
  return node
}

describe('自定义模型弹窗', () => {
  it('打开：列出这个平台的全部模型，默认选第一条', async () => {
    const user = setup()
    openDialog(
      client({
        overrides: [
          // 人工加的模型也在候选里：它是这个平台现有的一条。
          create(ModelOverrideSchema, { id: 'glm-5', displayName: 'GLM-5' }),
        ],
      })
    )

    await ready()
    expect(await candidates(user)).toEqual(['glm-4.6', 'glm-4.5-air', 'glm-5'])
    // 总数就摆在下拉旁边：列表整不整一眼能看出来。
    expect(screen.getByText('共 3 个模型')).toBeInTheDocument()
    // 默认选第一条。
    expect(picker()).toHaveTextContent('glm-4.6')
    // 摆出来的是第一条那几格。上方不再有倍率输入框（倍率在下面计费里）。
    expect(field('显示名')).toHaveValue('GLM-4.6')
    expect(field('上下文')).toHaveValue('200000')
    expect(field('输出上限')).toHaveValue('128000')
    expect(screen.queryByLabelText('倍率')).toBeNull()
    // 目录里那条模型是「支持 thinking、但不报档位」：固定档位，档位下拉灰着。
    expect(selectOf('是否支持 thinking')).toHaveTextContent('固定档位')
    expect(selectOf('是否支持 Tool Call')).toHaveTextContent('是')
    expect(levelTrigger()).toBeDisabled()
    // 别的模型那几格不摆。
    expect(screen.queryByDisplayValue('GLM-4.5 Air')).toBeNull()
  })

  it('下拉里的条数就是目录与人工条目之和，每个 id 都在', async () => {
    const user = setup()
    // 拉到五条以上：列表被截断、或者只留“常用的几条”，这条就站不住。
    const models = Array.from({ length: 7 }, (_, at) =>
      create(CatalogModelSchema, { id: `glm-${at + 1}` })
    )
    openDialog(
      client({
        models,
        overrides: [
          // 改目录里已有的一条：不另算一条。
          create(ModelOverrideSchema, { id: 'glm-1', displayName: '改过的' }),
          // 目录里没有的：多算一条。
          create(ModelOverrideSchema, { id: '人工-a' }),
        ],
      })
    )

    await ready()
    const ids = await candidates(user)
    expect(ids).toEqual([
      'glm-1',
      'glm-2',
      'glm-3',
      'glm-4',
      'glm-5',
      'glm-6',
      'glm-7',
      '人工-a',
    ])
    // 总数摆在下拉旁边。
    expect(screen.getByText('共 8 个模型')).toBeInTheDocument()
  })

  it('落过自定义的那几条带「已改」，没改的没有', async () => {
    const user = setup()
    openDialog(
      client({
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            displayName: '改过的名字',
          }),
          create(ModelOverrideSchema, { id: 'glm-5', displayName: 'GLM-5' }),
        ],
      })
    )

    await ready()
    const options = await openPicker(user)
    const marks = options.map(
      (option) => within(option).queryByText('已改') !== null
    )
    // glm-4.6 改过、glm-4.5-air 没改、人工那条 glm-5 也是落过的。
    expect(marks).toEqual([true, false, true])
    await user.keyboard('{Escape}')
  })

  it('手填一个已有的 id：就是改那一条，不多出一行', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    await user.click(screen.getByRole('button', { name: '新增模型' }))
    await user.type(manualBox(), 'glm-4.5-air')

    // 填成已有那条：转去选它，手填那一格收起来。
    await waitFor(() => {
      expect(picker()).toHaveTextContent('glm-4.5-air')
    })
    expect(await candidates(user)).toEqual(['glm-4.6', 'glm-4.5-air'])
    expect(screen.getByText('共 2 个模型')).toBeInTheDocument()
    // 摆的也是它原有的那几格，不是空的一份。
    expect(field('显示名')).toHaveValue('GLM-4.5 Air')

    // 改一个字段：发出去的还是 glm-4.5-air 这一条。
    await user.type(field('显示名'), ' 改')
    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sent[0].overrides).toHaveLength(1)
    expect(sentOverride(sent[0]).id).toBe('glm-4.5-air')
  })

  it('改目录里原有的一条：只发一条 SetModelOverrides，不碰平台的模型清单', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    const updatePlatform = vi.fn(() => create(UpdatePlatformResponseSchema))
    openDialog(
      mockAdminClient({
        ListModels: () =>
          create(ListModelsResponseSchema, { models: catalog() }),
        ListModelOverrides: () =>
          create(ListModelOverridesResponseSchema, { overrides: [] }),
        SetModelOverrides: (input) => {
          sent.push(input)
          return create(SetModelOverridesResponseSchema)
        },
        UpdatePlatform: updatePlatform,
      })
    )

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    const name = field('显示名')
    await user.clear(name)
    await user.type(name, '改过的名字')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sent[0].overrides).toHaveLength(1)
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.5-air',
      displayName: '改过的名字',
    })
    // 改的是目录里原有的模型：只落一条人工条目，平台行的模型清单一个字不动。
    expect(updatePlatform).not.toHaveBeenCalled()
  })

  it('选第二条：只显示它那一套字段', async () => {
    const user = setup()
    openDialog(client({}))

    await ready()
    await chooseModel(user, 'glm-4.5-air')

    expect(picker()).toHaveTextContent('glm-4.5-air')
    expect(field('显示名')).toHaveValue('GLM-4.5 Air')
    expect(field('上下文')).toHaveValue('128000')
    expect(field('输出上限')).toHaveValue('16384')
    expect(screen.queryByLabelText('倍率')).toBeNull()
    // 目录报了两档：档位可选，两档都选着。
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await pickedLevels(user)).toEqual(['low', 'high'])
    // 第一条的那几格已经不在界面上了。
    expect(screen.queryByDisplayValue('200000')).toBeNull()
  })

  it('手填一个新 id：发一条新增，保存后列表里出现它', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    let saved = false
    const admin = mockAdminClient({
      ListModels: () => create(ListModelsResponseSchema, { models: catalog() }),
      ListModelOverrides: () =>
        create(ListModelOverridesResponseSchema, {
          overrides: saved
            ? [create(ModelOverrideSchema, { id: 'glm-9' })]
            : [],
        }),
      SetModelOverrides: (input) => {
        sent.push(input)
        saved = true
        return create(SetModelOverridesResponseSchema)
      },
    })

    renderWithClient({
      client: admin,
      children: <PlatformModelsButton platform={PLATFORM} />,
    })

    await user.click(screen.getByRole('button', { name: '自定义模型' }))
    await ready()
    await user.click(screen.getByRole('button', { name: '新增模型' }))

    expect(manualBox()).toHaveValue('')
    await user.type(manualBox(), 'glm-9')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 只发这一条：id 是填的，工具调用与档位是新增行的默认值。
    expect(sent[0].overrides).toHaveLength(1)
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-9',
      reasoning: true,
      toolCall: true,
    })
    expect(sentEffort(sent[0])).toEqual(['low', 'medium', 'high'])

    // 存完弹窗关掉；再打开时它就落在下拉里了。
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    await user.click(screen.getByRole('button', { name: '自定义模型' }))
    await ready()
    expect(await candidates(user)).toEqual(['glm-4.6', 'glm-4.5-air', 'glm-9'])
  })

  it('没改动：保存禁用、说一句「没有改动」，一个请求都不发', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    expect(saveButton()).toBeDisabled()
    expect(screen.getByText('没有改动')).toBeInTheDocument()

    // 点也发不出去。
    await user.click(saveButton())
    expect(sent).toHaveLength(0)

    // 换一条再换回来：还是没改动。
    await chooseModel(user, 'glm-4.5-air')
    await chooseModel(user, 'glm-4.6')
    expect(saveButton()).toBeDisabled()
    expect(sent).toHaveLength(0)
  })

  it('改一个字段：发出去的只有这一条，且只带这一个字段', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    const name = field('显示名')
    await user.clear(name)
    await user.type(name, '改过的名字')

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sent[0].overrides).toHaveLength(1)
    // 逐字段对：只有显示名这一格，别的格一个都没写进去。
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: '改过的名字',
    })
    for (const key of UNTOUCHED_FIELDS) {
      expect(sentOverride(sent[0])).not.toHaveProperty(key)
    }
    // 档位没碰过：这一格根本不出现（跟「不能选档」的空列表不是一回事）。
    expect(sentOverride(sent[0])).not.toHaveProperty('effortOptions')
  })

  it('改一个字段：原来人工写下的别的字段原样带上去', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        sent,
        overrides: [
          // 人工写过两格：一个数字，一个 0（0 是「免费」，不是「没填」）。
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            contextWindow: 123456,
            credits: 0,
          }),
        ],
      })
    )

    await ready()
    expect(field('上下文')).toHaveValue('123456')
    // 上方倍率输入框已移除；人工写下的 credits 没碰也会原样带上去。
    expect(screen.queryByLabelText('倍率')).toBeNull()

    const name = field('显示名')
    await user.clear(name)
    await user.type(name, '改过的名字')

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 存的这一条是换掉它那一整行：这一轮没碰的人工格要重新带上。
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: '改过的名字',
      contextWindow: 123456,
      credits: 0,
    })
  })

  it('人工加的模型改一个字段：它自己与原来写的字段都还在', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        sent,
        overrides: [
          // 目录里没有 glm-5：整条都是人写的。
          create(ModelOverrideSchema, {
            id: 'glm-5',
            displayName: 'GLM-5',
            contextWindow: 64000,
            credits: 0,
          }),
        ],
      })
    )

    await ready()
    await chooseModel(user, 'glm-5')
    expect(field('显示名')).toHaveValue('GLM-5')
    await user.type(field('输出上限'), '8000')

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-5',
      displayName: 'GLM-5',
      contextWindow: 64000,
      maxOutputTokens: 8000,
      credits: 0,
    })
  })

  it('新增模型：只填 id 的一条，工具调用与档位带默认值', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    await user.click(screen.getByRole('button', { name: '新增模型' }))

    // 新增的这一条文本格是空的：只填 id，其余走新增默认值。
    expect(manualBox()).toHaveValue('')
    expect(field('显示名')).toHaveValue('')
    expect(field('上下文')).toHaveValue('')
    // 默认支持 tool_call，thinking 默认档位可选、默认选三档。
    expect(selectOf('是否支持 Tool Call')).toHaveTextContent('是')
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await pickedLevels(user)).toEqual(['low', 'medium', 'high'])
    await user.type(manualBox(), 'glm-5')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-5',
      reasoning: true,
      toolCall: true,
    })
    expect(sentEffort(sent[0])).toEqual(['low', 'medium', 'high'])
  })

  it('删除：对当前这条发 DeleteModelOverride', async () => {
    const user = setup()
    const deleted: DeleteInput[] = []
    openDialog(
      client({
        deleted,
        overrides: [
          // 人工加进来的模型：库里有它一条人工条目。
          create(ModelOverrideSchema, { id: 'glm-5', displayName: 'GLM-5' }),
        ],
      })
    )

    await ready()
    await chooseModel(user, 'glm-5')
    await user.click(screen.getByRole('button', { name: '删除 glm-5' }))

    await waitFor(() => {
      expect(deleted).toHaveLength(1)
    })
    expect(deleted[0]).toMatchObject({
      platformId: 'workbuddy-cn',
      modelId: 'glm-5',
    })
    // 删完这条不在候选里了；选中落到前一条。
    await waitFor(() => {
      expect(picker()).toHaveTextContent('glm-4.5-air')
    })
    expect(await candidates(user)).toEqual(['glm-4.6', 'glm-4.5-air'])
  })

  it('删除目录里那条改过的：删完回到目录那份值', async () => {
    const user = setup()
    const deleted: DeleteInput[] = []
    openDialog(
      client({
        deleted,
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            displayName: '改过的名字',
          }),
        ],
      })
    )

    await ready()
    expect(field('显示名')).toHaveValue('改过的名字')

    await user.click(screen.getByRole('button', { name: '删除 glm-4.6' }))

    await waitFor(() => {
      expect(deleted).toHaveLength(1)
    })
    expect(deleted[0]).toMatchObject({
      platformId: 'workbuddy-cn',
      modelId: 'glm-4.6',
    })
    // 目录里还有这一条：人工那部分没了，摆的是目录那份值。
    await waitFor(() => {
      expect(field('显示名')).toHaveValue('GLM-4.6')
    })
    expect(await candidates(user)).toContain('glm-4.6')
    // 跟基准一样了：没有改动可存。
    expect(saveButton()).toBeDisabled()
  })

  it('档位下拉固定七档可选，目录报的档位默认选着，能勾掉再勾上', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: leveledCatalog(), sent }))

    await ready()
    // 目录报了三档：一进来就是「档位可选」，三档都选着。
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await levelOptions(user)).toEqual(LEVEL_OPTIONS)
    expect(await pickedLevels(user)).toEqual(['low', 'high', 'max'])
    // 每一档都能去掉、也能再选上。
    await toggleLevel(user, 'high')
    expect(await pickedLevels(user)).toEqual(['low', 'max'])
    await toggleLevel(user, 'high')
    expect(await pickedLevels(user)).toEqual(['low', 'high', 'max'])

    await toggleLevel(user, 'max')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 选着的那两档写进去，剩下的那档不写。
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-4.6-max',
      reasoning: true,
      effortOptions: { levels: ['low', 'high'] },
    })
    expect(sentEffort(sent[0])).toEqual(['low', 'high'])
  })

  it('目录没报档位：选「档位可选」后用固定档位下拉选，存下去', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    // 目录里 glm-4.6 只说了支持 thinking，一档都没报：先摆成固定档位，档位下拉灰着。
    expect(selectOf('是否支持 thinking')).toHaveTextContent('固定档位')
    expect(levelTrigger()).toBeDisabled()

    await chooseOption(user, '是否支持 thinking', '档位可选')
    // 目录一档都没报：一档都没选，可选的是固定那几档。
    expect(await pickedLevels(user)).toEqual([])
    await toggleLevel(user, 'low')
    await toggleLevel(user, 'high')
    expect(await pickedLevels(user)).toEqual(['low', 'high'])

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 按固定档位顺序写回去。
    expect(sentEffort(sent[0])).toEqual(['low', 'high'])
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-4.6',
      reasoning: true,
      effortOptions: { levels: ['low', 'high'] },
    })
  })

  it('档位下拉：中途改档位后按固定顺序保存', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: leveledCatalog(), sent }))

    await ready()
    expect(await pickedLevels(user)).toEqual(['low', 'high', 'max'])

    await toggleLevel(user, 'xhigh')
    await toggleLevel(user, 'medium')
    expect(await pickedLevels(user)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    await toggleLevel(user, 'max')
    await toggleLevel(user, 'xhigh')
    expect(await pickedLevels(user)).toEqual(['low', 'medium', 'high'])

    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentEffort(sent[0])).toEqual(['low', 'medium', 'high'])
  })

  it('选「不支持 thinking」：档位下拉灰掉，也不写档位', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await pickedLevels(user)).toEqual(['low', 'high'])

    await chooseOption(user, '是否支持 thinking', '不支持 thinking')

    // 档位组件还在同一行的位置上，但灰着不可展开。
    expect(levelTrigger()).toBeDisabled()
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull()

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 只说一句「不支持 thinking」：档位那一格不写。
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.5-air',
      reasoning: false,
    })
    expect(sentEffort(sent[0])).toBeUndefined()
  })

  it('从「不支持 thinking」切回「档位可选」：档位仍来自目录', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    // 先去掉一档：这一行上就只剩下 low。
    await toggleLevel(user, 'high')
    expect(await pickedLevels(user)).toEqual(['low'])

    await chooseOption(user, '是否支持 thinking', '不支持 thinking')
    await chooseOption(user, '是否支持 thinking', '档位可选')

    // 回来的不是上一回剩下的那一档，而是目录里那两档。
    expect(await pickedLevels(user)).toEqual(['low', 'high'])

    // 再去掉一档：这一下是真的改了，可以存。
    await toggleLevel(user, 'high')
    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentEffort(sent[0])).toEqual(['low'])
  })

  it('档位选「固定档位」：发上去是写了的空列表', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ sent }))

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')

    await chooseOption(user, '是否支持 thinking', '固定档位')
    expect(levelTrigger()).toBeDisabled()

    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 支持 thinking 但明确不能选档：跟「没写档位」不是一回事。
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-4.5-air',
      reasoning: true,
    })
    expect(sentEffort(sent[0])).toEqual([])
  })

  it('读回「写了、一档都没有」的人工条目：那一格是「固定档位」', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        sent,
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.5-air',
            effortOptions: { levels: [] },
          }),
        ],
      })
    )

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    // 目录说这条报了两档，人工说一档都没有：人工那份说得算，不能摆成「档位可选」。
    expect(selectOf('是否支持 thinking')).toHaveTextContent('固定档位')
    expect(levelTrigger()).toBeDisabled()

    // 这一格没碰：原样带回去，不然改个名字就把它淡成「没写档位」了。
    await user.type(field('显示名'), ' 改')
    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toHaveProperty('effortOptions')
    expect(sentEffort(sent[0])).toEqual([])
  })

  it('档位可选却一档都没留：保存禁用，那一格报错', async () => {
    const user = setup()
    openDialog(
      client({
        overrides: [
          // 人工写下的那一档，拿掉了就是没留。目录里 glm-4.6 没报档位，
          // 所以摆的是手工加的那一档。
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            effortOptions: { levels: ['low'] },
          }),
        ],
      })
    )

    await ready()
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await pickedLevels(user)).toEqual(['low'])
    await toggleLevel(user, 'low')

    const message = await screen.findByText(
      'glm-4.6 · 档位可选，就至少留一档'
    )
    expect(saveButton()).toBeDisabled()
    expect(describedError(levelTrigger())).toBe(message)
  })

  it('人工写过的那几档：下拉里原样选着，能再改', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        sent,
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            effortOptions: { levels: ['low', 'xhigh'] },
          }),
        ],
      })
    )

    await ready()
    // 人工写下的那两档原样选着。
    expect(await pickedLevels(user)).toEqual(['low', 'xhigh'])

    await toggleLevel(user, 'medium')
    expect(await pickedLevels(user)).toEqual(['low', 'medium', 'xhigh'])

    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentEffort(sent[0])).toEqual(['low', 'medium', 'xhigh'])
  })

  it('人工条目只写了「支持 thinking」：档位仍从目录取', async () => {
    const user = setup()
    openDialog(
      client({
        overrides: [
          // 自定义模型表那一份只说了支持 thinking，一档都没写：档位不该因此
          // 变成「不能选档」，目录里报的那两档仍要选出来。
          create(ModelOverrideSchema, { id: 'glm-4.5-air', reasoning: true }),
        ],
      })
    )

    await ready()
    await chooseModel(user, 'glm-4.5-air')
    expect(selectOf('是否支持 thinking')).toHaveTextContent('档位可选')
    expect(await pickedLevels(user)).toEqual(['low', 'high'])
  })

  it('上方倍率输入框已移除，计费倍率直接摆在计费框里', async () => {
    openDialog(client({}))

    await ready()
    expect(screen.queryByLabelText('倍率')).toBeNull()
    expect(screen.getByLabelText('计费倍率')).toBeInTheDocument()
    expect(screen.queryByLabelText('倍率')).toBeNull()
    expect(screen.queryByRole('button', { name: '计费方式' })).toBeNull()
  })

  it('校验：新加的一条没填 id 就拦下，并指到那一格', async () => {
    const user = setup()
    openDialog(client({}))

    await ready()
    await user.click(screen.getByRole('button', { name: '新增模型' }))

    const message = await screen.findByText('新模型 3 · 模型 id 不能空')
    expect(saveButton()).toBeDisabled()

    const box = manualBox()
    expect(box).toHaveAttribute('aria-invalid', 'true')
    expect(describedError(box)).toBe(message)
  })

  it('校验：上下文与输出上限只收非负整数，超了 int32 也先拦下', async () => {
    const user = setup()
    openDialog(client({}))

    await ready()
    const context = field('上下文')

    await user.clear(context)
    await user.type(context, '-1')
    expect(
      await screen.findByText('glm-4.6 · 上下文：不能是负数')
    ).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    expect(context).toHaveAttribute('aria-invalid', 'true')

    await user.clear(context)
    await user.type(context, '1.5')
    expect(
      await screen.findByText('glm-4.6 · 上下文：要填整数')
    ).toBeInTheDocument()

    await user.clear(context)
    await user.type(context, '2147483648')
    expect(
      await screen.findByText('glm-4.6 · 上下文：不能超过 2147483647')
    ).toBeInTheDocument()

    await user.clear(context)
    await user.type(context, '2147483647')
    expect(screen.queryByText(/· 上下文：/)).not.toBeInTheDocument()
    expect(context).not.toHaveAttribute('aria-invalid')
    expect(saveButton()).toBeEnabled()

    // 输出上限那几格同样判。
    const output = field('输出上限')
    await user.clear(output)
    await user.type(output, '-5')
    expect(
      await screen.findByText('glm-4.6 · 输出上限：不能是负数')
    ).toBeInTheDocument()
  })

  it('校验：id 跟另一条只差大小写也算重复，保存禁用', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    // 库里已经有一条只差大小写的：路由匹配模型 id 不分大小写，两条说的是同一个
    // 模型，存下去互相打架 —— 服务端拒（MODEL_ID_DUPLICATE），面板先拦。
    openDialog(
      client({
        sent,
        overrides: [create(ModelOverrideSchema, { id: 'GLM-4.6' })],
      })
    )

    await ready()
    const message = await screen.findByText(
      'glm-4.6 · 模型 id 和另一条只差大小写'
    )
    expect(picker()).toHaveAttribute('aria-invalid', 'true')
    expect(describedError(picker())).toBe(message)
    const button = saveButton()
    expect(button).toBeDisabled()

    // 改别的格也放不行：这一条照样存不下去。点下去不发请求。
    await user.type(field('显示名'), ' 改')
    expect(saveButton()).toBeDisabled()
    await user.click(saveButton())
    expect(sent).toEqual([])
  })

  it('字段顺序：thinking / 档位一行，Tool Call 在 thinking 下面，计费框最下面', async () => {
    openDialog(client({}))

    await ready()
    const thinking = selectOf('是否支持 thinking')
    const levels = levelTrigger()
    const toolCall = selectOf('是否支持 Tool Call')
    const displayName = field('显示名')
    const billing = field('计费倍率')
    const after = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(after(thinking, levels)).toBe(true)
    expect(after(levels, toolCall)).toBe(true)
    expect(after(displayName, thinking)).toBe(true)
    expect(after(toolCall, billing)).toBe(true)

    // 两列网格：thinking / 档位占第一行，Tool Call 是第三个，落到第二行第一列，
    // 也就是 thinking 正下方。
    const grid = thinking.closest('.sm\\:grid-cols-2')
    expect(grid).not.toBeNull()
    expect(levels.closest('.sm\\:grid-cols-2')).toBe(grid)
    expect(toolCall.closest('.sm\\:grid-cols-2')).toBe(grid)
    const cells = [...(grid?.children ?? [])]
    expect(cells.indexOf(thinking.parentElement!)).toBe(0)
    expect(cells.indexOf(levels.parentElement!)).toBe(1)
    expect(cells.indexOf(toolCall.parentElement!)).toBe(2)
    // 计费框直接展开：计费倍率就在里面，不用先点开。
    expect(field('计费倍率')).toBeInTheDocument()
  })

  it('自定义那部分取不到：保存禁用、显示原因，重试能再来一次', async () => {
    const user = setup()
    let attempts = 0
    openDialog(
      client({
        listOverrides: () => {
          attempts += 1
          if (attempts === 1) {
            throw new ConnectError('库里那行读不出来', Code.Internal)
          }
          return { overrides: [] }
        },
      })
    )

    expect(
      await screen.findByText(/自定义那部分取不到：.*库里那行读不出来/)
    ).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()

    await user.click(screen.getByRole('button', { name: '重试' }))

    // 重试成功：那一条摆出来了。
    await ready()
    expect(picker()).toHaveTextContent('glm-4.6')
  })

  it('保存失败：弹窗不关，服务端那句话原样显示', async () => {
    const user = setup()
    const closed: boolean[] = []
    openDialog(
      client({
        // 这一族方法的失败是一次 Connect 错误，没有 ok / message 两格。
        save: () => {
          throw new ConnectError(
            '模型 glm-4.6 的上下文不合法：要填正整数',
            Code.InvalidArgument
          )
        },
      }),
      (open) => closed.push(open)
    )

    await ready()
    await user.type(field('显示名'), ' 改')
    await user.click(saveButton())

    expect(
      await screen.findByText(/参数不合法：模型 glm-4.6 的上下文不合法/)
    ).toBeInTheDocument()
    // 弹窗没被关掉：还得改。
    expect(closed).not.toContain(false)
  })

  it('保存成功：弹窗关掉', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    const closed: boolean[] = []
    openDialog(
      client({ sent }),
      (open) => closed.push(open)
    )

    await ready()
    await user.type(field('显示名'), ' 改')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 存上了就把弹窗关掉，不用人再点一次取消。
    await waitFor(() => {
      expect(closed).toEqual([false])
    })
  })

  it('删除失败：服务端说没有这条，弹窗里原样显示', async () => {
    const user = setup()
    openDialog(
      client({
        overrides: [create(ModelOverrideSchema, { id: 'glm-5' })],
        deleteAnswer: () => {
          throw new ConnectError(
            '这个平台没有这条人工元数据：glm-5',
            Code.NotFound
          )
        },
      })
    )

    await ready()
    await chooseModel(user, 'glm-5')
    await user.click(screen.getByRole('button', { name: '删除 glm-5' }))

    expect(
      await screen.findByText(/资源不存在：这个平台没有这条人工元数据/)
    ).toBeInTheDocument()
    // 没删成：这条还在。
    expect(await candidates(user)).toContain('glm-5')
  })

  it('平台卡片上有入口：点哪一行就取哪一行的目录', async () => {
    const user = setup()
    const askedModels: string[] = []
    const askedOverrides: string[] = []
    const admin = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [
            create(UpstreamSchema, {
              id: 'workbuddy-cn',
              kind: 'workbuddy',
              label: 'WorkBuddy 中国区',
              state: UpstreamState.READY,
              // 播种出来的平台都有行：归插件（plugin_ids 挂着），人工元数据写在那一行上。
              pluginIds: ['workbuddy'],
              accounts: [],
            }),
            create(UpstreamSchema, {
              id: 'workbuddy-global',
              kind: 'workbuddy',
              label: 'WorkBuddy 海外',
              state: UpstreamState.READY,
              pluginIds: ['workbuddy'],
              accounts: [],
            }),
          ],
        }),
      ListAccounts: () => create(ListAccountsResponseSchema, { accounts: [] }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, { credentials: [] }),
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'workbuddy',
              label: 'WorkBuddy',
              state: PluginState.ACTIVE,
            }),
          ],
        }),
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, { kinds: [] }),
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, { models: [] }),
      ListModels: (input) => {
        askedModels.push(input.upstreamId ?? '')
        // 两行的目录不一样：取错了平台这件事就藏不住。
        return create(ListModelsResponseSchema, {
          models:
            input.upstreamId === 'workbuddy-global'
              ? [create(CatalogModelSchema, { id: 'glm-global' })]
              : catalog(),
        })
      },
      ListModelOverrides: (input) => {
        askedOverrides.push(input.platformId ?? '')
        return create(ListModelOverridesResponseSchema, { overrides: [] })
      },
    })

    renderWithClient({ client: admin, children: <UpstreamsPage /> })

    const row = (await screen.findByText('WorkBuddy 海外')).closest('tr')
    if (!row) throw new Error('找不到 WorkBuddy 海外 那一行')
    // 操作列不再有「自定义模型」按钮；入口在模型信息那一列，带 hover 动效。
    expect(
      within(row).queryByRole('button', { name: '自定义模型' })
    ).not.toBeInTheDocument()
    const entry = within(row).getByRole('button', { name: /个模型/ })
    expect(entry.className).toContain('hover:bg-accent')
    expect(within(row).getByText('更新时间：—')).toBeInTheDocument()
    await user.click(entry)

    const dialog = await screen.findByRole('dialog')
    const box = await within(dialog).findByRole('combobox', { name: '模型 id' })
    expect(box).toHaveTextContent('glm-global')
    expect(askedModels).toEqual(['workbuddy-global'])
    expect(askedOverrides).toEqual(['workbuddy-global'])
  })
})

/**
 * 上游报的计费摆成什么样。
 *
 * 只看 `billing` 自己那几个字段：换平台、换方言都不该改动这一行的写法，所以这一组
 * 用例全用同一个平台的目录，只换 `billing`。
 */
describe('自定义模型弹窗：上游报的计费', () => {
  /** 弹窗这一整块的文字（含那些格子里的值）。 */
  function dialogText(): string {
    return document.body.textContent ?? ''
  }

  /** 目录里就一条模型，带上传入的计费。 */
  function withBilling(billing: MessageInitShape<typeof ModelBillingSchema>) {
    return [
      create(CatalogModelSchema, {
        id: 'glm-4.6',
        displayName: 'GLM-4.6',
        reasoning: true,
        toolCall: true,
        billing: create(ModelBillingSchema, billing),
      }),
    ]
  }

  /** 打开弹窗、等目录到手。 */
  async function openWith(
    billing: MessageInitShape<typeof ModelBillingSchema>
  ) {
    openDialog(client({ models: withBilling(billing) }))
    await ready()
    // 摆的是选中的第一条：它那几格出来了才算这一轮摆完。
    expect(field('显示名')).toHaveValue('GLM-4.6')
  }

  it('CNY 的三项都报了就摆三项，带 ¥ 与单位', async () => {
    await openWith({
      mode: 'token',
      currency: 'CNY',
      inputPerMillion: 8,
      outputPerMillion: 28,
      cacheReadPerMillion: 2,
    })

    expect(dialogText()).toContain('输入 ¥8 / 输出 ¥28 / 缓存读 ¥2 每百万 token')
  })

  it('上游没报缓存读：只摆输入与输出两项', async () => {
    await openWith({
      mode: 'token',
      currency: 'CNY',
      inputPerMillion: 8,
      outputPerMillion: 28,
    })

    expect(dialogText()).toContain('输入 ¥8 / 输出 ¥28 每百万 token')
    expect(dialogText()).not.toContain('缓存读 ¥')
    expect(field('缓存读 / 1M Tokens')).toHaveValue('')
  })

  it('没有币种就只摆数字，不带符号', async () => {
    await openWith({
      mode: 'token',
      inputPerMillion: 8,
      outputPerMillion: 28,
    })

    expect(dialogText()).toContain('输入 8 / 输出 28 每百万 token')
    expect(dialogText()).not.toContain('¥')
    expect(dialogText()).not.toContain('$')
  })

  it('上游没报价（全 0 又没币种、unknown）：只读行不摆，编辑框也不预填', async () => {
    await openWith({
      mode: 'token',
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      unknown: true,
    })

    // 全 0 也是「不知道」：摆成 ¥0 等于把不知道说成免费。
    expect(dialogText()).not.toContain('¥')
    expect(dialogText()).not.toContain('每百万 token')
    expect(dialogText()).not.toContain('平台报价')
    expect(field('输入 / 1M Tokens')).toHaveValue('')
  })

  it('mode 是 none 就什么都不摆', async () => {
    await openWith({
      mode: 'none',
      currency: 'CNY',
      inputPerMillion: 8,
      outputPerMillion: 28,
    })

    expect(dialogText()).not.toContain('¥')
    expect(dialogText()).not.toContain('每百万 token')
    expect(dialogText()).not.toContain('平台报价')
  })

  it('倍率计费的摆 ×，分时段倍率补在后面', async () => {
    await openWith({
      mode: 'multiplier',
      credits: 0.15,
      multipliers: [2, 0.5],
    })

    expect(dialogText()).toContain('倍率 ×0.15')
    expect(dialogText()).toContain('分时段倍率 ×2/×0.5')
  })

  it('USD 写 $，不写 ¥', async () => {
    await openWith({
      mode: 'token',
      currency: 'USD',
      inputPerMillion: 1.5,
      outputPerMillion: 6,
    })

    expect(dialogText()).toContain('输入 $1.5 / 输出 $6 每百万 token')
    expect(dialogText()).not.toContain('¥')
  })

  it('积分报价写「积分」，不摆契约值 CREDITS', async () => {
    await openWith({
      mode: 'token',
      currency: 'CREDITS',
      inputPerMillion: 8,
      outputPerMillion: 28,
    })

    expect(dialogText()).toContain('输入 积分 8 / 输出 积分 28 每百万 token')
    expect(dialogText()).not.toContain('CREDITS')
  })

  it('缓存维持也摆进那一行，跟缓存读分开', async () => {
    await openWith({
      mode: 'token',
      currency: 'CNY',
      inputPerMillion: 8,
      cacheReadPerMillion: 2,
      cacheRetentionPerMillion: 5,
    })

    expect(dialogText()).toContain(
      '输入 ¥8 / 缓存读 ¥2 / 缓存维持 ¥5 每百万 token'
    )
  })

  it('换到没报计费的模型：那一行跟着不见', async () => {
    const user = setup()
    openDialog(
      client({
        models: [
          create(CatalogModelSchema, {
            id: 'glm-4.6',
            displayName: 'GLM-4.6',
            billing: create(ModelBillingSchema, {
              mode: 'token',
              currency: 'CNY',
              inputPerMillion: 8,
              outputPerMillion: 28,
            }),
          }),
          create(CatalogModelSchema, {
            id: 'glm-4.5-air',
            displayName: 'GLM-4.5 Air',
          }),
        ],
      })
    )

    await ready()
    expect(dialogText()).toContain('输入 ¥8 / 输出 ¥28 每百万 token')

    await chooseModel(user, 'glm-4.5-air')
    expect(field('显示名')).toHaveValue('GLM-4.5 Air')
    expect(dialogText()).not.toContain('¥')
    expect(dialogText()).not.toContain('每百万 token')
  })
})

describe('自定义模型弹窗：计费那一块', () => {
  function dialogText(): string {
    return document.body.textContent ?? ''
  }

  /** 目录：上游报了 CNY 8 / 28 / 2 的一条模型（按 token，带缓存读）。 */
  function priced(): CatalogModel[] {
    return [
      create(CatalogModelSchema, {
        id: 'glm-4.6',
        displayName: 'GLM-4.6',
        billing: create(ModelBillingSchema, {
          mode: 'token',
          currency: 'CNY',
          inputPerMillion: 8,
          outputPerMillion: 28,
          cacheReadPerMillion: 2,
        }),
      }),
    ]
  }

  /** 目录：上游关于计费一个字都没报。 */
  function unpriced(): CatalogModel[] {
    return [
      create(CatalogModelSchema, { id: 'glm-4.6', displayName: 'GLM-4.6' }),
    ]
  }

  /** 计费框已直接展开：这个帮手只为让下面的用例照旧一行调，不再点按。 */
  async function expandBilling(user: ReturnType<typeof userEvent.setup>) {
    void user
  }
  it('计费直接展开：币种与全部单价都在，目录价已预填到编辑框', async () => {
    const user = setup()
    openDialog(client({ models: priced() }))

    await ready()
    // 只读摘要还在；编辑框同一时刻就摆着，不需要先点开。
    expect(dialogText()).toContain('输入 ¥8 / 输出 ¥28 / 缓存读 ¥2 每百万 token')
    expect(screen.queryByRole('button', { name: '计费方式' })).toBeNull()
    expect(screen.getByRole('combobox', { name: '币种' })).toHaveTextContent('CNY')
    expect(field('输入 / 1M Tokens')).toHaveValue('8')
    expect(field('输出 / 1M Tokens')).toHaveValue('28')
    expect(field('缓存读 / 1M Tokens')).toHaveValue('2')
    expect(field('缓存维持 / 1M Tokens/Hour')).toHaveValue('')
    expect(field('计费倍率')).toHaveValue('')
    // 币种里有「积分」这一项，面板不写契约值 CREDITS。
    await user.click(screen.getByRole('combobox', { name: '币种' }))
    expect(await screen.findByRole('option', { name: '积分' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
  })

  it('目录报倍率计费：倍率预填到计费框，改显示名不把预填计费写回', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        sent,
        models: [
          create(CatalogModelSchema, {
            id: 'glm-4.6',
            displayName: 'GLM-4.6',
            billing: create(ModelBillingSchema, {
              mode: 'multiplier',
              credits: 0.15,
            }),
          }),
        ],
      })
    )

    await ready()
    expect(field('计费倍率')).toHaveValue('0.15')

    // 只改显示名：目录预填的倍率没被碰过，不能当人工覆盖写回。
    await user.type(field('显示名'), '!')
    await user.click(saveButton())
    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: 'GLM-4.6!',
    })
  })

  it('人工计费覆盖优先于目录预填：没写的人工格才用目录值', async () => {
    openDialog(
      client({
        models: priced(),
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            billingCurrency: 'USD',
            billingInputPerMillion: 99,
            billingMultiplier: 0.5,
          }),
        ],
      })
    )

    await ready()
    expect(screen.getByRole('combobox', { name: '币种' })).toHaveTextContent('USD')
    expect(field('输入 / 1M Tokens')).toHaveValue('99')
    expect(field('输出 / 1M Tokens')).toHaveValue('28')
    expect(field('计费倍率')).toHaveValue('0.5')
  })

  it('上游没报计费也能填：存上去不带方式，四个单价与币种自己说话', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: unpriced(), sent }))

    await ready()
    expect(dialogText()).not.toContain('平台报价')
    await expandBilling(user)

    await user.type(field('输入 / 1M Tokens'), '16')
    await user.type(field('输出 / 1M Tokens'), '64')
    await user.type(field('缓存读 / 1M Tokens'), '3.2')
    await user.type(field('缓存维持 / 1M Tokens/Hour'), '1.5')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 没写 billingMode：填了 token 那几格，由后端推断成 token。
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      billingCurrency: 'CNY',
      billingInputPerMillion: 16,
      billingOutputPerMillion: 64,
      billingCacheReadPerMillion: 3.2,
      billingCacheRetentionPerMillion: 1.5,
    })
    expect(sentOverride(sent[0])).not.toHaveProperty('billingMode')
  })

  it('同时填倍率与单价：一块都存下来，不按方式丢任何一格', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: unpriced(), sent }))

    await ready()
    await expandBilling(user)
    await user.type(field('输入 / 1M Tokens'), '16')
    await user.type(field('计费倍率'), '0.15')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      billingCurrency: 'CNY',
      billingInputPerMillion: 16,
      billingMultiplier: 0.15,
    })
    expect(sentOverride(sent[0])).not.toHaveProperty('billingMode')
  })

  it('换币种：USD 发上去就是 USD', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: unpriced(), sent }))

    await ready()
    await expandBilling(user)
    await chooseOption(user, '币种', 'USD')
    await user.type(field('输入 / 1M Tokens'), '0.15')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0]).billingCurrency).toBe('USD')
    expect(sentOverride(sent[0]).billingInputPerMillion).toBe(0.15)
  })

  it('积分：界面写「积分」，发上去是契约值 CREDITS', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ models: unpriced(), sent }))

    await ready()
    await expandBilling(user)
    await chooseOption(user, '币种', '积分')
    expect(screen.getByRole('combobox', { name: '币种' })).toHaveTextContent('积分')
    await user.type(field('输入 / 1M Tokens'), '100')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0]).billingCurrency).toBe('CREDITS')
    expect(sentOverride(sent[0]).billingInputPerMillion).toBe(100)
    expect(dialogText()).not.toContain('CREDITS')
  })

  it('写了全部计费格的人工条目：展开每一格都在，改别的格原样带上去', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        models: unpriced(),
        sent,
        overrides: [
          create(ModelOverrideSchema, {
            id: 'glm-4.6',
            billingMode: 'token',
            billingCurrency: 'CREDITS',
            billingInputPerMillion: 8,
            billingOutputPerMillion: 28,
            billingCacheReadPerMillion: 2,
            billingCacheRetentionPerMillion: 3,
            billingMultiplier: 0.5,
          }),
        ],
      })
    )

    await ready()
    await expandBilling(user)
    expect(screen.getByRole('combobox', { name: '币种' })).toHaveTextContent('积分')
    expect(field('输入 / 1M Tokens')).toHaveValue('8')
    expect(field('输出 / 1M Tokens')).toHaveValue('28')
    expect(field('缓存读 / 1M Tokens')).toHaveValue('2')
    expect(field('缓存维持 / 1M Tokens/Hour')).toHaveValue('3')
    expect(field('计费倍率')).toHaveValue('0.5')

    // 计费没碰：换掉的是那一整行，写着值的每一格都要重新带上。
    await user.type(field('显示名'), '!')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: 'GLM-4.6!',
      billingMode: 'token',
      billingCurrency: 'CREDITS',
      billingInputPerMillion: 8,
      billingOutputPerMillion: 28,
      billingCacheReadPerMillion: 2,
      billingCacheRetentionPerMillion: 3,
      billingMultiplier: 0.5,
    })
  })

  it('原有「不收费」：没碰计费就照抄 mode=none', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        models: unpriced(),
        sent,
        overrides: [
          create(ModelOverrideSchema, { id: 'glm-4.6', billingMode: 'none' }),
        ],
      })
    )

    await ready()
    await user.type(field('显示名'), '!')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: 'GLM-4.6!',
      billingMode: 'none',
    })
  })

  it('原有「不收费」又填了单价：不再照抄方式，交给后端推断', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        models: unpriced(),
        sent,
        overrides: [
          create(ModelOverrideSchema, { id: 'glm-4.6', billingMode: 'none' }),
        ],
      })
    )

    await ready()
    await expandBilling(user)
    await user.type(field('输入 / 1M Tokens'), '16')
    await user.click(saveButton())

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 照抄 none 等于把刚填的价作废：这一格不写，让后端按填的格推断。
    expect(sentOverride(sent[0])).not.toHaveProperty('billingMode')
    expect(sentOverride(sent[0])).toMatchObject({
      id: 'glm-4.6',
      billingCurrency: 'CNY',
      billingInputPerMillion: 16,
    })
  })

  it('人工写了就摆「人工填写」，不是「平台报价」', async () => {
    openDialog(
      client({
        models: [
          create(CatalogModelSchema, {
            id: 'glm-4.6',
            displayName: 'GLM-4.6',
            billing: create(ModelBillingSchema, {
              mode: 'token',
              currency: 'CNY',
              inputPerMillion: 8,
              outputPerMillion: 28,
              overridden: true,
            }),
          }),
        ],
      })
    )

    await ready()
    expect(dialogText()).toContain('人工填写')
    expect(dialogText()).not.toContain('平台报价')
    expect(dialogText()).toContain('输入 ¥8 / 输出 ¥28 每百万 token')
  })

  it('人工写了「不收费」：只读行写「不收费」，不是一片空白', async () => {
    openDialog(
      client({
        models: [
          create(CatalogModelSchema, {
            id: 'glm-4.6',
            displayName: 'GLM-4.6',
            billing: create(ModelBillingSchema, {
              mode: 'none',
              overridden: true,
            }),
          }),
        ],
      })
    )

    await ready()
    expect(dialogText()).toContain('人工填写')
    expect(dialogText()).toContain('不收费')
  })

  it('校验：负的单价与缓存维持都拦下保存，并指到那一格', async () => {
    const user = setup()
    openDialog(client({ models: unpriced() }))

    await ready()
    await expandBilling(user)

    const input = field('输入 / 1M Tokens')
    await user.type(input, '-1')
    expect(
      await screen.findByText('glm-4.6 · 输入单价：不能是负数')
    ).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')

    await user.clear(input)
    const retention = field('缓存维持 / 1M Tokens/Hour')
    await user.type(retention, '-2')
    expect(
      await screen.findByText('glm-4.6 · 缓存维持单价：不能是负数')
    ).toBeInTheDocument()
    expect(retention).toHaveAttribute('aria-invalid', 'true')
    expect(saveButton()).toBeDisabled()
  })

  it('校验：负的倍率拦下保存', async () => {
    const user = setup()
    openDialog(client({ models: unpriced() }))

    await ready()
    await expandBilling(user)
    await user.type(field('计费倍率'), '-0.15')

    expect(
      await screen.findByText('glm-4.6 · 计费倍率：不能是负数')
    ).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
  })

describe('模型协议覆盖', () => {
  it('已存的 protocol 回显，改选后保存带上新值', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(
      client({
        overrides: [create(ModelOverrideSchema, { id: 'glm-4.6', protocol: 'messages' })],
        sent,
      })
    )

    await ready()
    await chooseModel(user, 'glm-4.6')
    // 人工条目里写着 messages：协议那一格直接显示它，不摆「跟随默认」。
    expect(selectOf('协议')).toHaveTextContent('messages')

    await user.click(selectOf('协议'))
    await user.click(await screen.findByRole('option', { name: 'responses' }))
    expect(selectOf('协议')).toHaveTextContent('responses')

    await user.click(saveButton())
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sentOverride(sent[0])).toEqual({ id: 'glm-4.6', protocol: 'responses' })
  })

  it('没存过 protocol：摆「跟随平台默认（responses）」，没动就不带这一格', async () => {
    const user = setup()
    const sent: SaveInput[] = []
    openDialog(client({ overrides: [], sent }))

    await ready()
    await chooseModel(user, 'glm-4.6')
    expect(selectOf('协议')).toHaveTextContent('跟随平台默认（responses）')

    // 只改显示名：发出去的那一条里没有 protocol。
    const name = field('显示名')
    await user.clear(name)
    await user.type(name, '改过的名字')
    await user.click(saveButton())
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sentOverride(sent[0])).toEqual({
      id: 'glm-4.6',
      displayName: '改过的名字',
    })
    expect(sent[0].overrides?.[0]).not.toHaveProperty('protocol')
  })
})
})
