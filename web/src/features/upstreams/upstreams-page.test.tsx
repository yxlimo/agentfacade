import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  AddAccountResponseSchema,
  BeginLoginResponseSchema,
  DeletePlatformResponseSchema,
  DeletePublishedModelResponseSchema,
  ListAccountsResponseSchema,
  ListCredentialsResponseSchema,
  ListPlatformKindsResponseSchema,
  ListPluginsResponseSchema,
  ListPublishedModelsResponseSchema,
  ListUpstreamsResponseSchema,
  LoginSessionSchema,
  PlatformKindSchema,
  PluginCapability,
  PluginSchema,
  PluginState,
  ProviderPolicy,
  PublishedModelSchema,
  PublishedTargetSchema,
  UpdatePlatformResponseSchema,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamsPage } from '@/features/upstreams/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: toastError,
    success: toastSuccess,
  }),
  Toaster: () => null,
}))

/** 一个插件注册的平台：表里有行，地址与目录由插件提供。 */
function platform(
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {}
) {
  const base: MessageInitShape<typeof UpstreamSchema> = {
    id: 'minimax',
    primaryId: 3n,
    kind: 'minimax',
    label: 'MiniMax Code',
    region: 'cn',
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: 1,
    hasEnabledAccount: true,
    // 播种出来的平台行归 dialect 插件：plugin_ids 非空，能改能删，目录归插件。
    pluginIds: ['minimax'],
    pluginRegistered: true,
    accounts: [
      create(AccountSchema, {
        id: 'minimax',
        platform: 'minimax',
        alias: '主账号',
        enabled: true,
        status: 'usable',
        credentialCount: 1,
      }),
    ],
  }
  return create(UpstreamSchema, Object.assign(base, overrides))
}

/** 一个开放平台（面板上加的那一行）：能改能删。 */
function openPlatform(
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {}
) {
  const base: MessageInitShape<typeof UpstreamSchema> = {
    id: 'my-gateway',
    kind: 'openai',
    label: '我的中转站',
    region: '',
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: 0,
    hasEnabledAccount: false,
    baseUrl: 'https://api.example.com/v1',
    pluginIds: [],
    // 开放平台的目录归上游：卡片上有「刷新模型目录」。能改能删。
    accounts: [],
  }
  return create(UpstreamSchema, Object.assign(base, overrides))
}

/**
 * 只有代码里有、表里没有行的平台。
 *
 * 现在播种的平台全在表里（每一族都有行），这一种只是形了那个分支：没有行就
 * 没有可改可删的东西。
 */
function codeOnly(
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {}
) {
  return platform({
    id: 'ghost',
    pluginRegistered: false,
    kind: 'ghost',
    label: '只有代码的平台',
    pluginIds: [],
    accountCount: 0,
    hasEnabledAccount: false,
    accounts: [],
    ...overrides,
  })
}

/**
 * 建平台时能选的类型（服务端登记的那一张）：
 *
 *   开放平台（openai）         从上游拉目录
 *   模拟客户端（minimax）      不拉（目录归代码）
 *
 * 两族都得在：卡片上摆不摆「刷新模型目录」看的就是这一类拉不拉。
 */
function platformKinds() {
  return [
    create(PlatformKindSchema, {
      kind: 'openai',
      label: 'OpenAI 兼容',
      category: 'open',
    }),
    create(PlatformKindSchema, {
      kind: 'minimax',
      label: 'MiniMax Code',
      presetId: 'minimax',
      category: 'plugin',
    }),
  ]
}

/** 一个主路由模型，它的目标指向某个平台。 */
function publishedModel(
  id: string,
  groupName: string,
  displayName = ''
) {
  return create(PublishedModelSchema, {
    id,
    displayName,
    enabled: true,
    published: true,
    targets: [
      create(PublishedTargetSchema, {
        groupName,
        upstreamModel: 'gpt-4o',
        weight: 1,
        enabled: true,
      }),
    ],
  })
}

/** 一个只有平台列表的假客户端：账号相关的请求按空答复。 */
function clientWith(
  upstreams: Upstream[],
  extra: Partial<Parameters<typeof mockAdminClient>[0]> = {}
) {
  return mockAdminClient({
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, { upstreams }),
    ListAccounts: () => create(ListAccountsResponseSchema, { accounts: [] }),
    ListCredentials: () =>
      create(ListCredentialsResponseSchema, { credentials: [] }),
    ListPublishedModels: () =>
      create(ListPublishedModelsResponseSchema, { models: [] }),
    ListPlatformKinds: () =>
      create(ListPlatformKindsResponseSchema, { kinds: platformKinds() }),
    // 平台页按插件登记表过滤行：默认全部启用（含 minimax/qoder）。
    ListPlugins: () =>
      create(ListPluginsResponseSchema, {
        plugins: [
          create(PluginSchema, {
            id: 'minimax',
            label: 'MiniMax Code',
            state: PluginState.ACTIVE,
            capabilities: [PluginCapability.FORWARD],
          }),
          create(PluginSchema, {
            id: 'qoder',
            label: 'Qoder',
            state: PluginState.ACTIVE,
            capabilities: [PluginCapability.FORWARD],
          }),
        ],
      }),
    ...extra,
  })
}

describe('上游页的平台列表', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('一行一个平台：名字与 id 从后端来，区域列已删', async () => {
    const client = clientWith([
      platform(),
      platform({
        id: 'qoder-cn',
        kind: 'qoder',
        label: 'Qoder（中国区）',
        region: 'cn',
        accountCount: 2,
        accounts: [],
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('MiniMax Code')).toBeInTheDocument()
    expect(screen.getByText('Qoder（中国区）')).toBeInTheDocument()
    // 平台的 id 是客户端路径里那一段，面板照原样显示。
    expect(screen.getByText('qoder-cn')).toBeInTheDocument()
    // 区域是给人看的话。
    expect(screen.queryByRole('columnheader', { name: '区域' })).not.toBeInTheDocument()
    expect(screen.queryByText('中国区')).not.toBeInTheDocument()
    // 账号数不再单列展示。
    expect(screen.queryByText('2')).not.toBeInTheDocument()
    expect(screen.queryByText('账号')).not.toBeInTheDocument()
  })

  it('新增平台右边有打开聊天的图标链接，带平台预置提示词并排在新增按钮之后', async () => {
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('MiniMax Code')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: '打开聊天' })
    expect(link).toHaveAttribute('title', '打开聊天')
    const url = new URL(link.getAttribute('href')!, 'http://localhost')
    expect(url.pathname.endsWith('/chat')).toBe(true)
    expect(url.searchParams.get('prompt')).toBe('帮我新增一个平台：')

    const addButton = screen.getByRole('button', { name: /新增平台/ })
    expect(
      addButton.compareDocumentPosition(link) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
  it('插件停用（state=OFF）：其播种行不渲染，用户自建行照常渲染', async () => {
    // platform() 的 pluginIds=['minimax']，登记表里把 minimax 置 off：该行应被 platformVisibleFor 藏掉；
    // codeOnly() 的 pluginIds=[]（用户行）不受影响。
    const client = clientWith([platform(), codeOnly()], {
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'minimax',
              label: 'MiniMax Code',
              state: PluginState.OFF,
              capabilities: [PluginCapability.FORWARD],
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    // 自建行照常在，播种行（minimax）不在。
    expect(await screen.findByText('只有代码的平台')).toBeInTheDocument()
    expect(screen.queryByText('MiniMax Code')).not.toBeInTheDocument()
  })

  it('多插件行：dialect 插件 OFF 但 quota 插件 ACTIVE 时行仍可见', async () => {
    // 藏行判据的数组版：plugin_ids 里没有任何 ACTIVE 才藏。
    // 第一个插件（dialect）OFF、第二个（quota）ACTIVE，行必须在。
    // 变异自查：platformVisibleFor 若只看第一个插件 OFF 就藏，本用例变红。
    const client = clientWith(
      [platform({ pluginIds: ['minimax', 'qiniu'] })],
      {
        ListPlugins: () =>
          create(ListPluginsResponseSchema, {
            plugins: [
              create(PluginSchema, {
                id: 'minimax',
                label: 'MiniMax Code',
                state: PluginState.OFF,
                capabilities: [PluginCapability.FORWARD],
              }),
              create(PluginSchema, {
                id: 'qiniu',
                label: '七牛云资源包',
                state: PluginState.ACTIVE,
                capabilities: [PluginCapability.QUOTA],
              }),
            ],
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('MiniMax Code')).toBeInTheDocument()
  })

  it('开放平台只挂 quota/login 插件：插件 OFF 时平台行仍可见', async () => {
    const client = clientWith(
      [
        openPlatform({
          id: 'opencode-go',
          label: 'OpenCode Go',
          kind: 'responses',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1',
          pluginIds: ['opencode-go'],
        }),
      ],
      {
        ListPlugins: () =>
          create(ListPluginsResponseSchema, {
            plugins: [
              create(PluginSchema, {
                id: 'opencode-go',
                label: 'OpenCode Go',
                state: PluginState.OFF,
                capabilities: [PluginCapability.LOGIN, PluginCapability.QUOTA],
              }),
            ],
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('OpenCode Go')).toBeInTheDocument()
  })

  it('用户自建行（plugin_ids 空）：有编辑、删除与模型入口', async () => {
    const client = clientWith([codeOnly()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('只有代码的平台')

    const row = screen.getByText('只有代码的平台').closest('tr')
    if (!row) throw new Error('找不到那一行')
    expect(within(row).getByRole('button', { name: '编辑' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '删除' })).toBeInTheDocument()
    // 自定义模型入口在模型信息那一列；操作列不再有同名按钮。
    expect(within(row).getByRole('button', { name: /个模型/ })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: '自定义模型' })).not.toBeInTheDocument()
  })

  it('表头有模型信息列，操作列不再有竖向分隔线', async () => {
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    expect(screen.getByRole('columnheader', { name: '模型' })).toBeInTheDocument()
    const headers = screen.getAllByRole('columnheader')
    for (const header of headers) {
      expect(header.className).not.toContain('border-l')
    }
    const row = rowOf('MiniMax Code')
    const cells = within(row).getAllByRole('cell')
    for (const cell of cells) {
      expect(cell.className).not.toContain('border-l')
    }
  })

  it('操作列复用表格共享表面：sticky 表头与单元格继承行底色，展开选中后仍一致且按钮有 hover 对比', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    const actionHead = screen.getByRole('columnheader', { name: '操作' })
    expect(actionHead.className).toContain('sticky')
    expect(actionHead.className).toContain('right-0')
    expect(actionHead.className).toContain('bg-inherit')
    expect(actionHead.className).not.toContain('bg-background')
    expect(actionHead.className).toContain('text-center')
    expect(actionHead.className).not.toContain('text-right')
    expect(actionHead).toHaveAttribute('data-slot', 'table-action-head')

    const row = rowOf('MiniMax Code')
    expect(row.className).toContain('bg-card')
    expect(row.className).toContain('data-[state=selected]:bg-muted')
    const actionCell = within(row).getAllByRole('cell').slice(-1)[0]
    expect(actionCell.className).toContain('sticky')
    expect(actionCell.className).toContain('right-0')
    expect(actionCell.className).toContain('bg-inherit')
    expect(actionCell.className).toContain('[&_button:hover]:bg-foreground/10')
    expect(actionCell.className).not.toContain('bg-background')
    expect(actionCell.className).toContain('text-center')
    expect(actionCell.className).not.toContain('text-right')
    expect(actionCell).toHaveAttribute('data-slot', 'table-action-cell')
    const actionContainer = actionCell.querySelector(':scope > div')
    expect(actionContainer?.className).toContain('justify-center')
    expect(actionContainer?.className).not.toContain('justify-end')
    expect(actionCell.className).not.toContain('group-hover')

    await user.click(
      screen.getByRole('button', { name: '展开 minimax 的账号与凭据' })
    )
    const expandedRow = screen.getByText('MiniMax Code').closest('tr') as HTMLElement
    expect(expandedRow).toHaveAttribute('data-state', 'selected')
    const selectedActionCell = within(expandedRow).getAllByRole('cell').slice(-1)[0]
    expect(selectedActionCell.className).toContain('bg-inherit')
    const detailRow = screen
      .getByText(/每日签到/)
      .closest('tr') as HTMLElement
    expect(detailRow.className).toContain(
      'bg-[color-mix(in_oklab,var(--muted)_30%,var(--card))]'
    )
    expect(detailRow.className).not.toContain('bg-muted/30')
  })

  it('新增账号按钮只留图标，保留 aria-label 与 title', async () => {
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    const button = within(rowOf('MiniMax Code')).getByRole('button', {
      name: '新增账号',
    })
    expect(button).toHaveAttribute('title', '新增账号')
    expect(button).toHaveTextContent('')
  })

  it('状态按后端给的 state 显示', async () => {
    const client = clientWith([
      platform({ id: 'ready', label: '就绪的', state: UpstreamState.READY }),
      platform({
        id: 'empty',
        label: '没账号的',
        state: UpstreamState.NO_CREDENTIAL,
        accountCount: 0,
        hasEnabledAccount: false,
        accounts: [],
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('就绪')).toBeInTheDocument()
    expect(screen.getByText('未登录')).toBeInTheDocument()
  })

  it('平台行：不显示领取徽章（领取是插件页的事）', async () => {
    const client = clientWith([
      platform({
        id: 'with-name',
        label: '活动平台',
      }),
      platform({
        id: 'no-name',
        label: '无名活动平台',
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText('活动平台')).toBeInTheDocument()
    expect(screen.queryByText(/有额度可领/)).not.toBeInTheDocument()
    expect(screen.queryByText(/领取额度/)).not.toBeInTheDocument()
  })

  it('界面上不提「重启后生效」：开关是热的', async () => {
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    expect(screen.queryByText(/重启后生效/)).not.toBeInTheDocument()
    expect(screen.queryByText(/重启网关/)).not.toBeInTheDocument()
  })

  it('展开一个平台，看到它名下的账号', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    // 没展开的时候看不到账号。
    expect(screen.queryByText('主账号')).not.toBeInTheDocument()

    const toggle = await screen.findByRole('button', {
      name: '展开 minimax 的账号与凭据',
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'platform-accounts-minimax')
    await user.click(toggle)
    expect(
      screen.getByRole('button', { name: '收起 minimax 的账号与凭据' })
    ).toHaveAttribute('aria-expanded', 'true')
    const region = screen.getByRole('region', { name: '展开 minimax 的账号与凭据' })
    expect(region).toHaveAttribute('id', 'platform-accounts-minimax')

    expect(await screen.findByText('主账号')).toBeInTheDocument()
    // 账号就是 provider 表里那一行：面板显示别名，不展示数字 id；
    // 这里只剩平台 id 那一处 minimax 文本。
    expect(screen.getAllByText('minimax')).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: '收起 minimax 的账号与凭据' }))
    expect(screen.queryByText('主账号')).not.toBeInTheDocument()
  })

  it('账号没填别名时显示未命名账号，不把数字 id 摆出来', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([
      platform({
        accounts: [
          create(AccountSchema, {
            id: '42',
            platform: 'minimax',
            alias: '',
            enabled: true,
            status: 'usable',
            credentialCount: 1,
          }),
        ],
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })
    await user.click(
      await screen.findByRole('button', {
        name: '展开 minimax 的账号与凭据',
      })
    )
    expect(await screen.findByText('未命名账号')).toBeInTheDocument()
    expect(screen.queryByText('42')).not.toBeInTheDocument()
  })

  it('账号别名只有空白时同样显示未命名账号', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([
      platform({
        accounts: [
          create(AccountSchema, {
            id: '43',
            platform: 'minimax',
            alias: '   ',
            enabled: true,
            status: 'usable',
            credentialCount: 1,
          }),
        ],
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })
    await user.click(
      await screen.findByRole('button', {
        name: '展开 minimax 的账号与凭据',
      })
    )
    expect(await screen.findByText('未命名账号')).toBeInTheDocument()
    expect(screen.queryByText('43')).not.toBeInTheDocument()
  })

  it('平台下没有账号：展开时说明没有账号', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([
      platform({ accountCount: 0, accounts: [], hasEnabledAccount: false }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', {
        name: '展开 minimax 的账号与凭据',
      })
    )

    expect(await screen.findByText('这个平台还没有账号')).toBeInTheDocument()
  })

  it('「新增账号」带平台与别名，加完关掉弹窗', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { platform: string; alias: string }[] = []
    const client = clientWith([platform()], {
      AddAccount: (input) => {
        sent.push({
          platform: input.platform ?? '',
          alias: input.alias ?? '',
        })
        return create(AddAccountResponseSchema, { id: 'minimax-2' })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增账号' }))

    const dialog = await screen.findByRole('dialog')
    // 弹窗说清楚是在哪个平台下加，客户端地址不变。
    expect(within(dialog).getByText(/MiniMax Code/)).toBeInTheDocument()
    expect(within(dialog).getByText(/客户端地址不变/)).toBeInTheDocument()

    await user.type(within(dialog).getByLabelText('别名'), 'M plan')
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([{ platform: 'minimax', alias: 'M plan' }])
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
    expect(toastSuccess).toHaveBeenCalledWith('已新增')
  })

  it('别名可以不填：加的时候带空串，名字由服务端起', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([platform()], {
      AddAccount: (input) => {
        sent.push(input.alias ?? '')
        return create(AddAccountResponseSchema, { id: 'minimax-2' })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增账号' }))
    await user.click(await screen.findByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([''])
    })
  })

  it('插件登录平台：已有空账号行时复用它登录，不新建账号行', async () => {
    const user = userEvent.setup({ delay: null })
    const added: string[] = []
    const began: { upstreamId: string; accountId: string }[] = []
    const client = clientWith(
      [
        platform({
          accounts: [
            create(AccountSchema, {
              id: 'minimax-empty',
              platform: 'minimax',
              alias: '',
              enabled: true,
              status: 'missing',
              credentialCount: 0,
            }),
          ],
        }),
      ],
      {
        ListPlugins: () =>
          create(ListPluginsResponseSchema, {
            plugins: [
              create(PluginSchema, {
                id: 'minimax',
                label: 'MiniMax Code',
                state: PluginState.ACTIVE,
                capabilities: [
                  PluginCapability.FORWARD,
                  PluginCapability.LOGIN,
                ],
              }),
            ],
          }),
        AddAccount: () => {
          added.push('minimax')
          return create(AddAccountResponseSchema, { id: 'minimax-new' })
        },
        BeginLogin: (input) => {
          began.push({
            upstreamId: input.upstreamId ?? '',
            accountId: input.accountId ?? '',
          })
          return create(BeginLoginResponseSchema, {
            ok: true,
            message: '在面板上填账号与密码。',
            session: create(LoginSessionSchema, {
              loginId: 'login-1',
              upstreamId: input.upstreamId ?? '',
              accountId: input.accountId ?? '',
              status: 'pending',
              method: 'password',
              expiresAt: BigInt(Date.now() + 60_000),
            }),
          })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增账号' }))
    await waitFor(() => {
      expect(began).toEqual([
        { upstreamId: 'minimax', accountId: 'minimax-empty' },
      ])
    })
    expect(added).toEqual([])
  })

  it('插件登录平台：已有账号行有凭据就不算空行，另建一行', async () => {
    const user = userEvent.setup({ delay: null })
    const added: string[] = []
    const began: string[] = []
    const client = clientWith([platform()], {
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'minimax',
              label: 'MiniMax Code',
              state: PluginState.ACTIVE,
              capabilities: [PluginCapability.FORWARD, PluginCapability.LOGIN],
            }),
          ],
        }),
      AddAccount: () => {
        added.push('minimax')
        return create(AddAccountResponseSchema, { id: 'minimax-new' })
      },
      BeginLogin: (input) => {
        began.push(input.accountId ?? '')
        return create(BeginLoginResponseSchema, {
          ok: true,
          message: '在面板上填账号与密码。',
          session: create(LoginSessionSchema, {
            loginId: 'login-1',
            upstreamId: input.upstreamId ?? '',
            accountId: input.accountId ?? '',
            status: 'pending',
            method: 'password',
            expiresAt: BigInt(Date.now() + 60_000),
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增账号' }))
    await waitFor(() => {
      expect(added).toEqual(['minimax'])
      expect(began).toEqual(['minimax-new'])
    })
  })

  it('插件登录失败后重试：复用已经建出的空行，不再多建一行', async () => {
    const user = userEvent.setup({ delay: null })
    let upstreams = [
      platform({
        accountCount: 0,
        hasEnabledAccount: false,
        accounts: [],
      }),
    ]
    let listCalls = 0
    let addCalls = 0
    const began: string[] = []
    const client = clientWith(upstreams, {
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'minimax',
              label: 'MiniMax Code',
              state: PluginState.ACTIVE,
              capabilities: [PluginCapability.FORWARD, PluginCapability.LOGIN],
            }),
          ],
        }),
      ListUpstreams: () => {
        listCalls += 1
        return create(ListUpstreamsResponseSchema, { upstreams })
      },
      AddAccount: () => {
        addCalls += 1
        upstreams = [
          platform({
            accounts: [
              create(AccountSchema, {
                id: 'minimax-2',
                platform: 'minimax',
                alias: '',
                enabled: true,
                status: 'missing',
                credentialCount: 0,
              }),
            ],
          }),
        ]
        return create(AddAccountResponseSchema, { id: 'minimax-2' })
      },
      BeginLogin: (input) => {
        began.push(input.accountId ?? '')
        if (began.length === 1) {
          throw new ConnectError('登录没起来', Code.Internal)
        }
        return create(BeginLoginResponseSchema, {
          ok: true,
          message: '在面板上填账号与密码。',
          session: create(LoginSessionSchema, {
            loginId: 'login-1',
            upstreamId: input.upstreamId ?? '',
            accountId: input.accountId ?? '',
            status: 'pending',
            method: 'password',
            expiresAt: BigInt(Date.now() + 60_000),
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增账号' }))
    await waitFor(() => {
      expect(began).toEqual(['minimax-2'])
      expect(addCalls).toBe(1)
    })
    // 失败后列表重取回来，那一行空账号已经在平台名下。
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(1)
    })
    await user.click(screen.getByRole('button', { name: '新增账号' }))
    await waitFor(() => {
      expect(began).toEqual(['minimax-2', 'minimax-2'])
    })
    expect(addCalls).toBe(1)
  })

  it('平台列表取不到：给错误与重试，不假装是空的', async () => {
    const client = mockAdminClient({
      ListUpstreams: () => {
        throw new Error('网关炸了')
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    expect(await screen.findByText(/网关炸了/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重试/ })).toBeInTheDocument()
  })
})

/** 某一行的单元格：按平台名字找那一行。 */
function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('tr')
  if (!row) throw new Error(`找不到 ${name} 那一行`)
  return row
}

describe('平台的编辑与删除入口', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('模拟客户端平台：能改能删，没有刷新模型目录，也没有地址与额度插件', async () => {
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    const row = rowOf('MiniMax Code')

    // 表里有它这一行，所以能改能删。
    expect(within(row).getByRole('button', { name: '编辑' })).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '删除' })).toBeInTheDocument()
    // 目录归代码，不从上游拉：没有刷新那一格。
    expect(
      within(row).queryByRole('button', { name: '刷新模型目录' })
    ).not.toBeInTheDocument()
    // 地址与额度插件两格不摆。
    expect(within(row).queryByText(/https?:\/\//)).not.toBeInTheDocument()
    expect(within(row).queryByText(/额度插件/)).not.toBeInTheDocument()
  })

  it('自建的开放平台：编辑、刷新模型目录、删掉都在', async () => {
    const client = clientWith([openPlatform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    const row = rowOf('我的中转站')

    expect(within(row).getByRole('button', { name: '编辑' })).toBeInTheDocument()
    // 这一类从上游拉目录：清单到手就能点。
    await waitFor(() =>
      expect(
        within(row).getByRole('button', { name: '刷新模型目录' })
      ).toBeEnabled()
    )
    expect(within(row).getByRole('button', { name: '删除' })).toBeInTheDocument()
  })

  it('自定义模型入口：所有平台行都有（人工元数据归行）', async () => {
    const client = clientWith([codeOnly()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('只有代码的平台')
    expect(
      within(rowOf('只有代码的平台')).getByRole('button', {
        name: /个模型/,
      })
    ).toBeInTheDocument()
  })

  it('刷新模型目录只看是不是开放平台：模拟客户端没有，开放平台都有', async () => {
    // 目录归谁由平台的族决定：方言族（开放平台）一律从上游拉，模拟客户端的目录
    // 归代码。判据只有「是不是开放平台」这一条。
    const client = clientWith([
      platform({
        id: 'minimax',
        kind: 'minimax',
        label: 'MiniMax Code',
      }),
      openPlatform({
        id: 'qiniu',
        kind: 'qiniu',
        label: '七牛',
      }),
      openPlatform({
        id: 'opencode-go',
        kind: 'opencode',
        label: '自建中转',
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('七牛')
    await waitFor(() => {
      expect(
        within(rowOf('自建中转')).getByRole('button', {
          name: '刷新模型目录',
        })
      ).toBeInTheDocument()
    })
    // 开放平台：不管什么 kind，都有这个按钮。
    expect(
      within(rowOf('七牛')).getByRole('button', { name: '刷新模型目录' })
    ).toBeInTheDocument()
    // 模拟客户端：目录归代码，没有这个按钮。
    expect(
      within(rowOf('MiniMax Code')).queryByRole('button', {
        name: '刷新模型目录',
      })
    ).not.toBeInTheDocument()
  })

  it('表里有行的平台：模型入口在第二列且可点击、带 hover 动效', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    const entry = within(rowOf('我的中转站')).getByRole('button', {
      name: /个模型/,
    })
    expect(entry.className).toContain('hover:bg-accent')
    expect(
      within(rowOf('我的中转站')).getByText(/^更新时间：/)
    ).toBeInTheDocument()
    await user.click(entry)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('编辑模拟客户端：改名字能存，地址不带值', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: {
      primaryId: bigint
      label: string
      baseUrl: string
    }[] = []
    const client = clientWith([platform()], {
      UpdatePlatform: (input) => {
        sent.push({
          primaryId: input.primaryId ?? 0n,
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
        })
        return create(UpdatePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    await user.click(
      within(rowOf('MiniMax Code')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    // 地址不在（额度插件在哪个弹窗都没有控件）：这两格对模拟客户端没意义。
    expect(within(dialog).queryByLabelText('地址')).not.toBeInTheDocument()
    expect(within(dialog).queryByLabelText('额度插件')).not.toBeInTheDocument()

    const label = within(dialog).getByLabelText('名字')
    await user.clear(label)
    await user.type(label, '改过的名字')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          primaryId: 3n,
          label: '改过的名字',
          // 面板不往地址那一格放值。注意：合同里 string 没有 presence 位，
          // 落在这条 RPC 上「没带」与「带空串」是同一个字节 —— 面板那一侧
          // 「整格不出现」的断言在 platform-dialog.test.tsx 里。
          baseUrl: '',
        },
      ])
    })
  })

  it('类型清单取不到时，编辑模拟客户端也不摆地址', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([platform()], {
      ListPlatformKinds: () => {
        throw new Error('类型清单取不到')
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    await user.click(
      within(rowOf('MiniMax Code')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByLabelText('地址')).not.toBeInTheDocument()
    expect(within(dialog).queryByLabelText('额度插件')).not.toBeInTheDocument()
  })

  it('删模拟客户端的确认框与开放平台同一套话', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([platform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('MiniMax Code')
    const del = within(rowOf('MiniMax Code')).getByRole('button', {
      name: '删除',
    })
    // 扫主路由模型回来之前不给删：等它开。
    await waitFor(() => expect(del).toBeEnabled())
    await user.click(del)

    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('删除 MiniMax Code')).toBeInTheDocument()
    expect(
      within(confirm).getByText(
        /删除该平台会同时删除其名下的账号与凭据/
      )
    ).toBeInTheDocument()
    // 旧的「代码里的平台删不了」那类话不再出现。
    expect(within(confirm).queryByText(/代码里/)).not.toBeInTheDocument()
  })
})

/**
 * 上一次提交的失败不许串到下一次打开。
 *
 * 清的时机在**打开**那一侧：`openAddPlatform` / `openEditPlatform` 里把两个
 * mutation 都 reset 掉（见 index.tsx）。关闭那一侧刻意不清 —— 那种「提交中
 * 关窗、请求随后才失败」的残留，只有下一次打开时那一次 reset 盖得住。
 *
 * 第一条与第二条就是这条不变量的护栏：把打开处那对 reset 去掉，两条都得红。
 */
describe('上一次提交的失败不串到下一次打开', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('改平台失败后关掉，再打开另一个平台：看不到上一次的失败', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [
        openPlatform({ id: 'alpha', label: '甲平台' }),
        openPlatform({ id: 'beta', label: '乙平台' }),
      ],
      {
        // 失败是一次 Connect 错误（这一族方法没有 ok / message 两格）。
        UpdatePlatform: () => {
          throw new ConnectError('这个名字被别人用掉了', Code.AlreadyExists)
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('甲平台')
    await user.click(
      within(rowOf('甲平台')).getByRole('button', { name: '编辑' })
    )

    const first = await screen.findByRole('dialog')
    await user.click(within(first).getByRole('button', { name: '保存' }))
    // 失败的话弹窗留着，服务端那句话显示在表单旁边。
    expect(await within(first).findByRole('alert')).toHaveTextContent(
      '这个名字被别人用掉了'
    )

    // 关掉（取消），再打开另一个平台 —— 打开时那一侧会清这两个 mutation。
    await user.click(within(first).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )

    await user.click(
      within(rowOf('乙平台')).getByRole('button', { name: '编辑' })
    )

    const second = await screen.findByRole('dialog')
    expect(within(second).getByText('改平台 乙平台')).toBeInTheDocument()
    // 上一次那一单的失败不该串过来（它是在上一次打开时清掉的）。
    expect(within(second).queryByRole('alert')).not.toBeInTheDocument()
    expect(
      within(second).queryByText(/这个名字被别人用掉了/)
    ).not.toBeInTheDocument()
  })

  it('新建平台失败后关掉，再打开：看不到上一次的失败', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([], {
      AddPlatform: () => {
        throw new ConnectError('这个 id 已经有了', Code.AlreadyExists)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))

    const first = await screen.findByRole('dialog')
    // 新建空表单必填未填时「加上」被 blocked 禁用（platform-dialog 的
    // platformProblems：label/baseUrl 缺一即拦），请求根本不发，
    // 自然没有服务端失败的 alert。先把必填填满，让请求真发出去，
    // 服务端才回「这个 id 已经有了」。
    await user.type(within(first).getByLabelText('名字'), '重名平台')
    await user.type(within(first).getByLabelText('地址'), 'https://api.example.com/v1')
    await user.click(within(first).getByRole('button', { name: '加上' }))
    expect(await within(first).findByRole('alert')).toHaveTextContent(
      '这个 id 已经有了'
    )
    await user.click(within(first).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )

    await user.click(screen.getByRole('button', { name: '新增平台' }))

    const second = await screen.findByRole('dialog')
    expect(within(second).getByText('新增平台')).toBeInTheDocument()
    expect(within(second).queryByRole('alert')).not.toBeInTheDocument()
    expect(
      within(second).queryByText(/这个 id 已经有了/)
    ).not.toBeInTheDocument()
  })

  it('控制组：失败后不关窗再点保存，还是显示那句话', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      UpdatePlatform: (input) => {
        sent.push(input.id ?? '')
        throw new ConnectError('这个名字被别人用掉了', Code.AlreadyExists)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      '这个名字被别人用掉了'
    )

    // 控制组：不关窗、再点一次，那句话还在 —— 清状态不能把正在看的失败也清掉。
    await user.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      '这个名字被别人用掉了'
    )
  })
})

describe('删平台之前先扫主路由引用', () => {  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  /** 开放平台那一行。 */
  function rowOf(name: string): HTMLElement {
    const cell = screen.getByText(name).closest('tr')
    if (!cell) throw new Error(`找不到 ${name} 那一行`)
    return cell
  }

  /** 删平台那一行的「删掉」按钮。 */
  function deleteButton(): HTMLElement {
    return within(rowOf('我的中转站')).getByRole('button', { name: '删除' })
  }

  it('没有模型指向它：确认后只发 DeletePlatform', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 扫描还没回来之前删除入口是禁用的：等它开。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(sent).toEqual(['platform:my-gateway'])
    })
  })

  it('有模型指向它：弹框里列出来，确认后先删模型再删平台', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [publishedModel('gpt-4o', 'my-gateway', 'GPT-4o')],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 扫描还没回来之前删除入口是禁用的：等它开。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    // 弹框里把那个模型列出来：id 与显示名。
    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('gpt-4o')).toBeInTheDocument()
    expect(within(confirm).getByText(/GPT-4o/)).toBeInTheDocument()
    expect(
      within(confirm).getByText(/以下主路由模型将一并删除/)
    ).toBeInTheDocument()

    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      // 顺序：先删模型，再删平台。
      expect(sent).toEqual(['model:gpt-4o', 'platform:my-gateway'])
    })
  })

  it('有两个模型指向它：两个都删掉，再删平台', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            publishedModel('gpt-4o', 'my-gateway', 'GPT-4o'),
            publishedModel('claude-3', 'my-gateway', 'Claude 3'),
          ],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 扫描还没回来之前删除入口是禁用的：等它开。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('gpt-4o')).toBeInTheDocument()
    expect(within(confirm).getByText('claude-3')).toBeInTheDocument()

    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(sent).toEqual([
        'model:gpt-4o',
        'model:claude-3',
        'platform:my-gateway',
      ])
    })
  })

  it('取消：一个都不发', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [publishedModel('gpt-4o', 'my-gateway', 'GPT-4o')],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 扫描还没回来之前删除入口是禁用的：等它开。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '取消' }))

    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })
    expect(sent).toEqual([])
  })

  it('模型删失败：停在半路，不删平台，失败显示出来', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [publishedModel('gpt-4o', 'my-gateway', 'GPT-4o')],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        return create(DeletePublishedModelResponseSchema, {
          ok: false,
          message: '这个模型正被别的路由用着',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 扫描还没回来之前删除入口是禁用的：等它开。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    // 失败显示出来。
    expect(
      await within(confirm).findByText(/这个模型正被别的路由用着/)
    ).toBeInTheDocument()
    // 平台没删。
    expect(sent).toEqual(['model:gpt-4o'])
  })

  it('删到一半失败：已经删掉的不再重试，剩下的是下一个', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    // claude-3 第一次删不掉，gpt-4o 删得掉。
    let claudeFails = true
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            publishedModel('gpt-4o', 'my-gateway', 'GPT-4o'),
            publishedModel('claude-3', 'my-gateway', 'Claude 3'),
          ],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        if ((input.id ?? '') === 'claude-3' && claudeFails) {
          claudeFails = false
          return create(DeletePublishedModelResponseSchema, {
            ok: false,
            message: '这个模型正被别的路由用着',
          })
        }
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    // 第一个删掉了，第二个失败：平台没删。
    await waitFor(() => {
      expect(sent).toEqual(['model:gpt-4o', 'model:claude-3'])
    })
    expect(
      await within(confirm).findByText(/这个模型正被别的路由用着/)
    ).toBeInTheDocument()

    // 再试一次：只删还没删掉的那一个（gpt-4o 已经没了，不再动它）。
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(sent).toEqual([
        'model:gpt-4o',
        'model:claude-3',
        'model:claude-3',
        'platform:my-gateway',
      ])
    })
  })

  it('删到一半失败：取消后重开，只删还没删掉的那个', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    // claude-3 第一次删不掉（第二次能删掉），gpt-4o 删得掉。
    let claudeFails = true
    const client = clientWith([openPlatform()], {
      // 名单一直带着 gpt-4o：模拟模型删掉之后、重取回来之前的那段时间
      // （面板手上还是旧名单）。
      ListPublishedModels: () =>
        create(ListPublishedModelsResponseSchema, {
          models: [
            publishedModel('gpt-4o', 'my-gateway', 'GPT-4o'),
            publishedModel('claude-3', 'my-gateway', 'Claude 3'),
          ],
        }),
      DeletePublishedModel: (input) => {
        sent.push(`model:${input.id ?? ''}`)
        if ((input.id ?? '') === 'claude-3' && claudeFails) {
          claudeFails = false
          return create(DeletePublishedModelResponseSchema, {
            ok: false,
            message: '这个模型正被别的路由用着',
          })
        }
        return create(DeletePublishedModelResponseSchema, {
          ok: true,
          message: '已删除',
        })
      },
      DeletePlatform: (input) => {
        sent.push(`platform:${input.id ?? ''}`)
        return create(DeletePlatformResponseSchema)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await waitFor(() => expect(deleteButton()).toBeEnabled())
    await user.click(deleteButton())

    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    // 第一个删掉了，第二个失败：弹框留着。
    await waitFor(() => {
      expect(sent).toEqual(['model:gpt-4o', 'model:claude-3'])
    })
    expect(
      await within(confirm).findByText(/这个模型正被别的路由用着/)
    ).toBeInTheDocument()

    // 取消，再点开：已经删掉的那个不该再回到队列里。
    await user.click(within(confirm).getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })
    await user.click(deleteButton())

    const again = await screen.findByRole('alertdialog')
    // 弹框里列的应该只有还没删掉的那几个（确认之后弹框就关了，先记下来）。
    const listed = within(again)
      .queryAllByText(/^(gpt-4o|claude-3)$/)
      .map((node) => node.textContent)

    await user.click(within(again).getByRole('button', { name: '删除' }))

    // 只发还没删掉的那个：gpt-4o 不再发一遍。
    await waitFor(() => {
      expect(sent).toEqual([
        'model:gpt-4o',
        'model:claude-3',
        'model:claude-3',
        'platform:my-gateway',
      ])
    })
    expect(listed).toEqual(['claude-3'])
  })

  it('主路由模型列表还在查：删除入口不可用', async () => {
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () => new Promise<never>(() => {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(deleteButton()).toBeDisabled()
    expect(
      screen.getByText(/还在查哪些主路由模型指向它/)
    ).toBeInTheDocument()
  })

  it('主路由模型列表取不到：删除入口不可用，显示出原因', async () => {
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () => {
        throw new Error('网关炸了')
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(await screen.findByText(/查不到主路由模型/)).toBeInTheDocument()
    expect(deleteButton()).toBeDisabled()
  })

  it('主路由模型列表取不到：可以重扫一次', async () => {
    const user = userEvent.setup({ delay: null })
    let scans = 0
    const client = clientWith([openPlatform()], {
      ListPublishedModels: () => {
        scans += 1
        if (scans === 1) throw new Error('网关炸了')
        return create(ListPublishedModelsResponseSchema, { models: [] })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(await screen.findByText(/查不到主路由模型/)).toBeInTheDocument()
    expect(scans).toBe(1)

    // 重试入口：点它重扫一次。
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '重试' })
    )

    await waitFor(() => {
      expect(scans).toBe(2)
    })
    // 扫回来了：删除入口开了。
    await waitFor(() => expect(deleteButton()).toBeEnabled())
  })
})
