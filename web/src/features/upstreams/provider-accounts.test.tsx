import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Code, ConnectError } from '@connectrpc/connect'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  BalanceSummarySchema,
  CatalogModelSchema,
  BeginLoginResponseSchema,
  CredentialSchema,
  DeleteAccountResponseSchema,
  GetLoginStatusResponseSchema,
  ListAccountsResponseSchema,
  ListCredentialsResponseSchema,
  ListModelsResponseSchema,
  ListPluginsResponseSchema,
  ListUpstreamsResponseSchema,
  LoginSessionSchema,
  LogoutAccountResponseSchema,
  PluginCapability,
  PluginSchema,
  PluginState,
  ProviderPolicy,
  SetAccountEnabledResponseSchema,
  TestAccountInferenceResponseSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
  UpstreamState,
  UpdateProviderResponseSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { Account, Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamsPage } from '@/features/upstreams/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'
import { pointerDrag, stubRowGeometry } from '@/test/row-geometry'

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

/** 一个账号。 */
function account(
  overrides: Partial<MessageInitShape<typeof AccountSchema>> = {}
): Account {
  const base: MessageInitShape<typeof AccountSchema> = {
    id: 'minimax',
    platform: 'minimax',
    alias: '主账号',
    enabled: true,
    status: 'usable',
    credentialCount: 1,
    quota: create(UpstreamQuotaSchema, {
      balance: create(BalanceSummarySchema, {
        available: 1200,
        unit: 'credits',
        total: 2000,
        used: 800,
      }),
    }),
  }
  return create(AccountSchema, Object.assign(base, overrides))
}

/** 一个平台，带着它名下的账号。 */
function platform(accounts: Account[]): Upstream {
  return create(UpstreamSchema, {
    id: 'minimax',
    kind: 'minimax',
    label: 'MiniMax Code',
    region: 'cn',
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: accounts.length,
    hasEnabledAccount: accounts.some((row) => row.enabled),
    // 插件播种行：plugin_ids 挂 dialect 插件，登记表按它查 LOGIN 能力与可见性。
    pluginIds: ['minimax'],
    pluginRegistered: true,
    accounts,
  })
}

/** 假客户端。`session.credential` 改那条会话凭据的样子。 */
function clientWith(
  accounts: Account[],
  extra: Partial<Parameters<typeof mockAdminClient>[0]> = {},
  session: {
    credential?: Partial<{
      id: string
      kind: string
      status: string
      lastError: string
      inference: boolean
    }>
  } = {}
) {
  return mockAdminClient({
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, { upstreams: [platform(accounts)] }),
    ListAccounts: () => create(ListAccountsResponseSchema, { accounts }),
    // 登记表：minimax 插件带 FORWARD（播种行判据面）+ LOGIN 能力（登录按钮的判据面）且启用（行可见）。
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
    ListCredentials: (input) => {
      const accountId = input.accountId || accounts[0]?.id || 'minimax'
      return create(ListCredentialsResponseSchema, {
        credentials: [
          create(CredentialSchema, {
            id: `session:${accountId}`,
            accountId,
            kind: 'session',
            label: '登录会话',
            masked: 'ab****',
            fingerprint: 'a1b2',
            status: 'usable',
            ...session.credential,
          }),
        ],
      })
    },
    ...extra,
  })
}

/** 展开一个平台。 */
async function expand(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole('button', {
      name: '展开 minimax 的账号与凭据',
    })
  )
}

describe('平台下的账号', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('账号行显示别名、状态、凭据数与额度', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    const cell = await screen.findByText('主账号')
    const row = cell.closest('tr') as HTMLElement
    expect(row).not.toBeNull()
    expect(within(row).getByText('已登录')).toBeInTheDocument()
    // 凭据数由后端给。
    expect(within(row).getByText('1')).toBeInTheDocument()
    // 额度分三种，点数不写成钱。
    expect(screen.getByText('余额')).toBeInTheDocument()
    expect(screen.getByText('1,200 点')).toBeInTheDocument()
    // 注销在操作列最右：这一行里最后一个按钮就是它。
    const logout = within(row).getByRole('button', { name: '注销 主账号' })
    expect(within(row).getAllByRole('button').at(-1)).toBe(logout)
  })

  it('状态徽章下面不显示账号原因文本', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([
      account({
        status: 'error',
        detail: '凭据被上游拒了，要重新登录',
        credentialCount: 1,
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    const cell = await screen.findByText('主账号')
    const row = cell.closest('tr') as HTMLElement
    expect(within(row).getByText('出错')).toBeInTheDocument()
    expect(
      screen.queryByText('凭据被上游拒了，要重新登录')
    ).not.toBeInTheDocument()
  })

  it('账号冷却时不在状态徽章下显示冷却文本', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([
      account({
        cooldownUntilMs: 1793160000000n,
        cooldownReason: 'rate-limit',
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    const cell = await screen.findByText('主账号')
    const row = cell.closest('tr') as HTMLElement
    expect(within(row).queryByText(/冷却到/)).not.toBeInTheDocument()
    expect(within(row).queryByText(/rate-limit/)).not.toBeInTheDocument()
  })

  it('点「登录」按平台与账号行发起一次登录，login_id 记在 hash 里', async () => {
    const user = userEvent.setup({ delay: null })
    const began: { upstreamId: string; accountId: string }[] = []
    const client = clientWith(
      // 登录按钮按这个账号有没有可用的插件登录会话判，与账号状态解耦；
      // 没有会话（凭据列表为空）才显示按钮。
      [account({ status: 'missing' })],
      {
        ListCredentials: () =>
          create(ListCredentialsResponseSchema, { credentials: [] }),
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
              message: '在面板上填账号与密码。',
            }),
          })
        },
        GetLoginStatus: () =>
          create(GetLoginStatusResponseSchema, {
            ok: true,
            session: create(LoginSessionSchema, {
              loginId: 'login-1',
              upstreamId: 'minimax',
              accountId: 'minimax',
              status: 'pending',
              method: 'password',
              expiresAt: BigInt(Date.now() + 60_000),
              message: '在面板上填账号与密码。',
            }),
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const row = (await screen.findByText('主账号')).closest('tr')
    await user.click(
      within(row as HTMLElement).getByRole('button', { name: '登录' })
    )

    await waitFor(() => {
      expect(began).toEqual([{ upstreamId: 'minimax', accountId: 'minimax' }])
    })
    await waitFor(() => {
      expect(window.location.hash).toContain('login=login-1')
    })
  })

  it('「注销」要先确认，确认框写明凭据一起删，确认后发 DeleteAccount', async () => {
    const user = userEvent.setup({ delay: null })
    const deleted: string[] = []
    const loggedOut: string[] = []
    const client = clientWith([account({ credentialCount: 2 })], {
      DeleteAccount: (input) => {
        deleted.push(input.id ?? '')
        return create(DeleteAccountResponseSchema, {
          ok: true,
          message: '删掉了，连带 2 条凭据',
        })
      },
      LogoutAccount: (input) => {
        loggedOut.push(input.accountId ?? '')
        return create(LogoutAccountResponseSchema, { ok: true })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const row = (await screen.findByText('主账号')).closest('tr')
    const del = within(row as HTMLElement).getByRole('button', {
      name: '注销 主账号',
    })
    // 只有图标：文字没了，红色留着，读屏器靠 aria-label。
    expect(del).toHaveTextContent('')
    expect(del.className).toContain('text-destructive')
    await user.click(del)

    const dialog = await screen.findByRole('alertdialog')
    // 说清楚凭据一起删、删完回不来。
    expect(
      within(dialog).getByText(/同时删除其名下的 2 条凭据，且不可恢复/)
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText(/平台本身保留，客户端的地址不变/)
    ).toBeInTheDocument()
    // 还没确认：什么都没发。
    expect(deleted).toEqual([])

    await user.click(within(dialog).getByRole('button', { name: '注销' }))

    await waitFor(() => {
      expect(deleted).toEqual(['minimax'])
    })
    // 注销 = 删账号行，不是「只清凭据」。
    expect(loggedOut).toEqual([])
  })

  it('取消确认框：什么都不发', async () => {
    const user = userEvent.setup({ delay: null })
    const deleted: string[] = []
    const client = clientWith([account()], {
      DeleteAccount: (input) => {
        deleted.push(input.id ?? '')
        return create(DeleteAccountResponseSchema, { ok: true })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const row = (await screen.findByText('主账号')).closest('tr')
    await user.click(
      within(row as HTMLElement).getByRole('button', { name: '注销 主账号' })
    )

    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))

    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    })
    expect(deleted).toEqual([])
  })

  it('账号的开关走 SetAccountEnabled，状态以服务端的答复为准', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { accountId: string; enabled: boolean }[] = []
    let enabled = true
    const client = clientWith([], {
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [platform([account({ enabled })])],
        }),
      SetAccountEnabled: (input) => {
        enabled = input.enabled ?? false
        sent.push({
          accountId: input.accountId ?? '',
          enabled: input.enabled ?? false,
        })
        return create(SetAccountEnabledResponseSchema, {
          ok: true,
          pendingRestart: false,
          message: '已保存，已经生效',
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    const toggle = await screen.findByRole('switch', { name: '主账号 的开关' })
    expect(toggle).toBeChecked()

    await user.click(toggle)

    await waitFor(() => {
      expect(sent).toEqual([{ accountId: 'minimax', enabled: false }])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '主账号 的开关' })
      ).not.toBeChecked()
    })
  })

  it('两个账号各有各的开关：拨一个，发的是那一行的账号 id', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith(
      [
        account(),
        account({
          id: 'minimax-2',
          alias: 'M plan',
          enabled: false,
          status: 'missing',
          credentialCount: 0,
        }),
      ],
      {
        SetAccountEnabled: (input) => {
          sent.push(input.accountId ?? '')
          return create(SetAccountEnabledResponseSchema, {
            ok: true,
            message: '已保存，已经生效',
          })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('M plan')

    await user.click(screen.getByRole('switch', { name: 'M plan 的开关' }))

    await waitFor(() => {
      expect(sent).toEqual(['minimax-2'])
    })
  })

  it('点开关不把这一行选中，也不换下面凭据表的口径', async () => {
    const user = userEvent.setup({ delay: null })
    const asked: string[] = []
    const client = clientWith(
      [
        account(),
        account({ id: 'minimax-2', alias: 'M plan', credentialCount: 1 }),
      ],
      {
        SetAccountEnabled: () =>
          create(SetAccountEnabledResponseSchema, { ok: true }),
        ListCredentials: (input) => {
          asked.push(input.accountId ?? '')
          return create(ListCredentialsResponseSchema, { credentials: [] })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('M plan')

    // 默认选第一个账号。
    await waitFor(() => {
      expect(asked).toEqual([''])
    })

    await user.click(screen.getByRole('switch', { name: 'M plan 的开关' }))

    // 开关自己处理点击：不该把选中的账号换到第二行去。改完开关会重取账号，
    // 凭据跟着重取一次，但问的还是原来那个账号。
    await waitFor(() => {
      expect(toastSuccess).toHaveBeenCalled()
    })
    expect(new Set(asked)).toEqual(new Set(['']))
    expect(asked).not.toContain('minimax-2')
  })

  it('改别名发的是账号 id，不是平台 id', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; alias: string }[] = []
    const client = clientWith(
      [
        account({ id: 'minimax-2', alias: 'M plan' }),
        account({ id: 'minimax-3', alias: '备用' }),
      ],
      {
        UpdateProvider: (input) => {
          sent.push({
            id: input.id ?? '',
            alias: input.alias ?? '',
          })
          return create(UpdateProviderResponseSchema, { ok: true })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('备用')

    // 点第二个账号的铅笔：改的是那一行自己的名字。
    await user.click(screen.getByRole('button', { name: '编辑 minimax-3 的别名' }))
    const input = screen.getByLabelText('minimax-3 的别名')
    await user.clear(input)
    await user.type(input, '主账号备用')
    await user.click(screen.getByRole('button', { name: '保存别名' }))

    await waitFor(() => {
      expect(sent).toEqual([{ id: 'minimax-3', alias: '主账号备用' }])
    })
  })

  it('会话失效了给「重新登录」，点它走同一个账号的登录流程', async () => {
    const user = userEvent.setup({ delay: null })
    const began: { upstreamId: string; accountId: string }[] = []
    const client = clientWith(
      [account({ status: 'expired' })],
      {
        BeginLogin: (input) => {
          began.push({
            upstreamId: input.upstreamId ?? '',
            accountId: input.accountId ?? '',
          })
          return create(BeginLoginResponseSchema, {
            ok: true,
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
        GetLoginStatus: () =>
          create(GetLoginStatusResponseSchema, {
            ok: true,
            session: create(LoginSessionSchema, {
              loginId: 'login-1',
              upstreamId: 'minimax',
              accountId: 'minimax',
              status: 'pending',
              method: 'password',
              expiresAt: BigInt(Date.now() + 60_000),
            }),
          }),
      },
      { credential: { status: 'expired' } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(
      await screen.findByRole('button', { name: '重新登录' })
    )

    await waitFor(() => {
      expect(began).toEqual([{ upstreamId: 'minimax', accountId: 'minimax' }])
    })
  })

  it('会话好好的：不给「重新登录」，非推理凭据也不给测试按钮', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('session:minimax')

    expect(
      screen.queryByRole('button', { name: '重新登录' })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '测试' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '试一下' })).not.toBeInTheDocument()
    // 凭据表里也没有手动强制刷新。
    expect(
      screen.queryByRole('button', { name: '强制刷新' })
    ).not.toBeInTheDocument()
  })

  it('不是会话的凭据失效了也不给「重新登录」', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {},
      { credential: { kind: 'api_key', status: 'expired' } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('session:minimax')

    // key 失效了是换一把 key 的事，重新登录解决不了。
    expect(
      screen.queryByRole('button', { name: '重新登录' })
    ).not.toBeInTheDocument()
  })

  it('账号原因文本不上屏，凭据表的错误照常显示', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account({ status: 'error', detail: '凭据被上游拒了' })],
      {},
      { credential: { status: 'expired', lastError: 'refresh 被拒绝' } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    expect(await screen.findByText('refresh 被拒绝')).toBeInTheDocument()
    expect(screen.queryByText('凭据被上游拒了')).not.toBeInTheDocument()
  })

  it('类型列印中文，协议值不上屏', async () => {
    const user = userEvent.setup({ delay: null })
    const specs = [
      { id: 'session:minimax', kind: 'session', label: '主会话', shown: '登录会话' },
      {
        id: 'key:provider:minimax',
        kind: 'api_key',
        label: '推理用的那把',
        shown: '推理 Key',
      },
      {
        id: 'key:provider:minimax:cookie',
        kind: 'cookie',
        label: '门户那段',
        shown: '额度 Cookie',
      },
    ]
    const client = mockAdminClient({
      ListUpstreams: () =>
        create(ListUpstreamsResponseSchema, {
          upstreams: [platform([account({ credentialCount: 3 })])],
        }),
      ListAccounts: () =>
        create(ListAccountsResponseSchema, {
          accounts: [account({ credentialCount: 3 })],
        }),
      ListCredentials: (input) =>
        create(ListCredentialsResponseSchema, {
          credentials: specs.map((spec) =>
            create(CredentialSchema, {
              id: spec.id,
              accountId: input.accountId || 'minimax',
              kind: spec.kind,
              label: spec.label,
              masked: 'ab****',
              fingerprint: 'a1b2',
              status: 'usable',
            })
          ),
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    for (const spec of specs) {
      const row = (await screen.findByText(spec.id)).closest('tr')
      expect(row).not.toBeNull()
      // 徽章上写的是中文那一种。
      expect(within(row as HTMLElement).getByText(spec.shown)).toBeInTheDocument()
      // 协议值本身一个也不给看。
      expect(
        within(row as HTMLElement).queryByText(spec.kind)
      ).not.toBeInTheDocument()
    }

    // 整屏都不得出现这三个协议值（api_key / cookie / session）。
    for (const raw of ['api_key', 'cookie', 'session']) {
      expect(screen.queryByText(raw)).not.toBeInTheDocument()
    }
  })

  it('认不出的类型原样显示，不包一层「未知」', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {},
      { credential: { kind: 'plan_key' } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)

    // 后端冒出表里没有的类型时，把原值摆出来：这是「还没收敛干净」的信号。
    expect(await screen.findByText('plan_key')).toBeInTheDocument()
  })
})

describe('账号的排序赋值', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('权重列显示后端给的只读数值，不再有输入框', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account({ weight: 7 })])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const row = (await screen.findByText('主账号')).closest('tr') as HTMLElement
    expect(within(row).getByText('7')).toBeInTheDocument()
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
  })

  it('拖动换位后按位次存权重，别名一起带上', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; alias: string; weight: number }[] = []
    const client = clientWith(
      [
        account({ weight: 2 }),
        account({ id: 'minimax-2', alias: 'M plan', weight: 1 }),
      ],
      {
        UpdateProvider: (input) => {
          sent.push({
            id: input.id ?? '',
            alias: input.alias ?? '',
            weight: input.weight ?? -1,
          })
          return create(UpdateProviderResponseSchema, { ok: true })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const sort = screen.getByRole('button', {
      name: '排序 minimax 的账号',
    })
    await user.click(sort)
    expect(sort).toHaveTextContent('完成排序')
    expect(sort).toHaveAttribute('aria-pressed', 'true')

    const list = await screen.findByRole('list', {
      name: 'minimax 的账号排序',
    })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.getAttribute('data-account-id'))).toEqual([
      'minimax',
      'minimax-2',
    ])
    // 排序期间只给账号名与 id：状态、额度、开关那些列都不摆。
    expect(screen.queryByText('已登录')).not.toBeInTheDocument()
    expect(screen.queryByText('余额')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()

    stubRowGeometry()
    pointerDrag(items[0], 40)

    await waitFor(() => {
      expect(sent).toEqual([
        { id: 'minimax-2', alias: 'M plan', weight: 2 },
        { id: 'minimax', alias: '主账号', weight: 1 },
      ])
    })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.getAttribute('data-account-id'))
    ).toEqual(['minimax-2', 'minimax'])

    // 退出回到表格；位次没再变，不把同一批请求发第二遍。
    await user.click(sort)
    expect(
      await screen.findByRole('columnheader', { name: '账号' })
    ).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: '权重' })).toBeInTheDocument()
    expect(
      screen.queryByRole('list', { name: 'minimax 的账号排序' })
    ).not.toBeInTheDocument()
    expect(await screen.findAllByText('已登录')).toHaveLength(2)
    expect(sent).toHaveLength(2)
  })

  it('只挪了一个账号：没动的那一个不发权重', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; alias: string; weight: number }[] = []
    const client = clientWith(
      [
        account({ id: 'a', alias: '主账号', weight: 3 }),
        account({ id: 'b', alias: 'M plan', weight: 2 }),
        account({ id: 'c', alias: '备用', weight: 1 }),
      ],
      {
        UpdateProvider: (input) => {
          sent.push({
            id: input.id ?? '',
            alias: input.alias ?? '',
            weight: input.weight ?? -1,
          })
          return create(UpdateProviderResponseSchema, { ok: true })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(screen.getByRole('button', { name: '排序 minimax 的账号' }))
    const list = await screen.findByRole('list', {
      name: 'minimax 的账号排序',
    })
    await user.click(within(list).getByRole('button', { name: '上移 M plan' }))

    await waitFor(() => {
      expect(sent).toEqual([
        { id: 'b', alias: 'M plan', weight: 3 },
        { id: 'a', alias: '主账号', weight: 2 },
      ])
    })
    expect(sent).not.toContainEqual(expect.objectContaining({ id: 'c' }))
  })

  it('Alt+↓ 换位也按位次存权重', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; alias: string; weight: number }[] = []
    const client = clientWith(
      [
        account({ weight: 2 }),
        account({ id: 'minimax-2', alias: 'M plan', weight: 1 }),
      ],
      {
        UpdateProvider: (input) => {
          sent.push({
            id: input.id ?? '',
            alias: input.alias ?? '',
            weight: input.weight ?? -1,
          })
          return create(UpdateProviderResponseSchema, { ok: true })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(screen.getByRole('button', { name: '排序 minimax 的账号' }))
    const list = await screen.findByRole('list', {
      name: 'minimax 的账号排序',
    })
    const items = within(list).getAllByRole('listitem')
    fireEvent.keyDown(items[0], { key: 'ArrowDown', altKey: true })

    await waitFor(() => {
      expect(sent).toEqual([
        { id: 'minimax-2', alias: 'M plan', weight: 2 },
        { id: 'minimax', alias: '主账号', weight: 1 },
      ])
    })
  })

  it('单账号平台不给排序开关，平台级排序还在', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    expect(await screen.findByText('主账号')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '排序 minimax 的账号' })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '排序' })).toBeInTheDocument()
  })
  it('插件登录会话可用就隐藏登录按钮：账号状态不是 usable 也算已登录', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account({ status: 'missing' })])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    expect(await screen.findByText('主账号')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '登录' })).not.toBeInTheDocument()
  })

  it('只有推理 Key 没有插件登录会话：仍显示登录按钮', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()], {
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, {
          credentials: [
            create(CredentialSchema, {
              id: 'key:provider:minimax:key',
              accountId: 'minimax',
              kind: 'api_key',
              label: '推理 Key',
              status: 'usable',
              masked: 'sk-****',
              fingerprint: 'a1b2',
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    expect(await screen.findByText('主账号')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录' })).toBeInTheDocument()
  })

  it('同一平台的另一个账号没有会话时仍显示登录按钮：按账号分别判断', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [
        account(),
        account({ id: 'minimax-2', alias: 'M plan', status: 'usable', credentialCount: 1 }),
      ],
      {
        ListCredentials: () =>
          create(ListCredentialsResponseSchema, {
            credentials: [
              create(CredentialSchema, {
                id: 'session:provider:minimax',
                accountId: 'minimax',
                kind: 'session',
                label: '登录会话',
                status: 'usable',
                masked: 'ab****',
                fingerprint: 'a1b2',
              }),
            ],
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    expect(await screen.findByText('主账号')).toBeInTheDocument()
    expect(screen.getByText('M plan')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '登录' })).toHaveLength(1)
  })

})


describe('推理测试', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  function modelCatalog() {
    return create(ListModelsResponseSchema, {
      models: [
        create(CatalogModelSchema, { id: 'model-a' }),
        create(CatalogModelSchema, { id: 'model-b' }),
      ],
    })
  }

  it('只有推理凭据显示「测试」按钮，其他凭据没有', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account({ credentialCount: 2 })],
      {
        ListCredentials: (input) => {
          const accountId = input.accountId || 'minimax'
          return create(ListCredentialsResponseSchema, {
            credentials: [
              create(CredentialSchema, {
                id: 'session:minimax',
                accountId,
                kind: 'session',
                label: '登录会话',
                masked: 'ab****',
                fingerprint: 'a1b2',
                status: 'usable',
              }),
              create(CredentialSchema, {
                id: 'key:provider:minimax:key',
                accountId,
                kind: 'api_key',
                label: '推理 Key',
                masked: 'sk-****',
                fingerprint: 'c3d4',
                status: 'usable',
                inference: true,
              }),
            ],
          })
        },
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    const sessionRow = (
      await screen.findByText('session:minimax')
    ).closest('tr') as HTMLElement
    const inferenceRow = screen.getByText('key:provider:minimax:key').closest(
      'tr'
    ) as HTMLElement

    // 「测试」挂在账号行上，整张表只有这一颗；凭据行本身没有按钮。
    expect(screen.getAllByRole('button', { name: '测试' })).toHaveLength(1)
    expect(
      within(sessionRow).queryByRole('button', { name: '测试' })
    ).not.toBeInTheDocument()
    expect(
      within(inferenceRow).queryByRole('button', { name: '测试' })
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '试一下' })).not.toBeInTheDocument()
  })

  it('没有推理凭据时整张凭据表没有测试按钮', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await screen.findByText('session:minimax')

    expect(screen.queryByRole('button', { name: '测试' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '试一下' })).not.toBeInTheDocument()
  })

  it('点击「测试」打开对话框：默认 prompt 与目录里第一个模型', async () => {
    const user = userEvent.setup({ delay: null })
    const asked: string[] = []
    const client = clientWith(
      [account()],
      {
        ListModels: (input) => {
          asked.push(input.upstreamId ?? '')
          return modelCatalog()
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('推理测试')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('提示词')).toHaveValue('short reply ok')

    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
      expect(model).toHaveTextContent('model-a')
    })
    await waitFor(() => {
      expect(asked).toEqual(['minimax'])
    })
  })

  it('切换模型、改 prompt 后提交，payload 是本次选择', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { credentialId: string; model: string; prompt: string }[] = []
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: (input) => {
          sent.push({
            credentialId: input.credentialId ?? '',
            model: input.model ?? '',
            prompt: input.prompt ?? '',
          })
          return create(TestAccountInferenceResponseSchema, {
            ok: true,
            message: '推理正常',
            reply: 'pong',
            model: input.model ?? '',
            durationMs: 850n,
            promptTokens: 11n,
            completionTokens: 22n,
            totalTokens: 33n,
            tokensPerSecond: 12.5,
            checkedAt: 1n,
          })
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')

    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
      expect(model).toHaveTextContent('model-a')
    })
    await user.click(model)
    await user.click(await screen.findByRole('option', { name: 'model-b' }))

    const prompt = within(dialog).getByLabelText('提示词')
    await user.clear(prompt)
    await user.type(prompt, 'say hi')
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          credentialId: 'session:minimax',
          model: 'model-b',
          prompt: 'say hi',
        },
      ])
    })
  })

  it('空 prompt 也能提交，由后端按默认处理', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { prompt: string }[] = []
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: (input) => {
          sent.push({ prompt: input.prompt ?? '' })
          return create(TestAccountInferenceResponseSchema, {
            ok: true,
            reply: 'ok',
            model: input.model ?? '',
            durationMs: 500n,
            promptTokens: 1n,
            completionTokens: 1n,
            totalTokens: 2n,
            tokensPerSecond: 2,
          })
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    await user.clear(within(dialog).getByLabelText('提示词'))
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(sent).toEqual([{ prompt: '' }])
    })
  })

  it('模型有可选推理档位时展示选择，并把选中的档位发给后端', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { effort?: string }[] = []
    const client = clientWith(
      [account()],
      {
        ListModels: () =>
          create(ListModelsResponseSchema, {
            models: [
              create(CatalogModelSchema, {
                id: 'model-a',
                effortOptions: ['low', 'high'],
              }),
            ],
          }),
        TestAccountInference: (input) => {
          sent.push({ effort: input.effort })
          return create(TestAccountInferenceResponseSchema, {
            ok: true,
            reply: 'ok',
            model: input.model ?? '',
            durationMs: 10n,
            promptTokens: 1n,
            completionTokens: 1n,
            totalTokens: 2n,
            tokensPerSecond: 1,
          })
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    const effort = within(dialog).getByRole('combobox', { name: '推理档位' })
    await user.click(effort)
    await user.click(await screen.findByRole('option', { name: 'high' }))
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(sent).toEqual([{ effort: 'high' }])
    })
  })

  it('成功结果显示本次 prompt、回复、耗时、token 数与速率，改 prompt 不冲掉结果', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: (input) =>
          create(TestAccountInferenceResponseSchema, {
            ok: true,
            message: '推理正常',
            reply: 'pong',
            model: input.model ?? '',
            durationMs: 850n,
            promptTokens: 11n,
            completionTokens: 22n,
            totalTokens: 33n,
            tokensPerSecond: 12.5,
            checkedAt: 1n,
          }),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    const prompt = within(dialog).getByLabelText('提示词')
    await user.clear(prompt)
    await user.type(prompt, 'say hi')
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(dialog.querySelector('[data-result="ok"]')).not.toBeNull()
    })
    const box = dialog.querySelector('[data-result="ok"]') as HTMLElement
    expect(box).toHaveTextContent('pong')
    expect(box).toHaveClass('border-emerald-500')
    // 统计在右侧：耗时、token 数与速率。
    expect(within(dialog).getByText('850 毫秒')).toBeInTheDocument()
    expect(within(dialog).getByText('11')).toBeInTheDocument()
    expect(within(dialog).getByText('22')).toBeInTheDocument()
    expect(within(dialog).getByText('33')).toBeInTheDocument()
    expect(within(dialog).getByText('12.5 token/秒')).toBeInTheDocument()
    // 结果区只放回复正文，不是 message，也不重复显示 prompt。
    expect(within(dialog).queryByText('推理正常')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('实际 prompt')).not.toBeInTheDocument()

    // 结果保留着，改 prompt 不许让它消失。
    await user.clear(prompt)
    await user.type(prompt, 'changed')
    expect(within(dialog).getByText('pong')).toBeInTheDocument()
    expect(prompt).toHaveValue('changed')
  })

  it('失败结果在对话框里展示 message，不只弹 toast', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: () =>
          create(TestAccountInferenceResponseSchema, {
            ok: false,
            message: '上游拒绝：key 无效',
            reply: '',
            model: 'model-a',
            durationMs: 300n,
            promptTokens: 0n,
            completionTokens: 0n,
            totalTokens: 0n,
            tokensPerSecond: 0,
          }),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(dialog.querySelector('[data-result="failed"]')).not.toBeNull()
    })
    const box = dialog.querySelector('[data-result="failed"]') as HTMLElement
    expect(box).toHaveTextContent('上游拒绝：key 无效')
    expect(box).toHaveClass('border-destructive')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('后端失败结果完整展示长 message，不带请求失败或推理请求失败前缀', async () => {
    const user = userEvent.setup({ delay: null })
    const full =
      'pipeline: upstream status 404: model xxx not found (POST https://u/v1/chat/completions model=xxx)'
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: () =>
          create(TestAccountInferenceResponseSchema, {
            ok: false,
            message: full,
            reply: '',
            model: 'model-a',
            durationMs: 300n,
            promptTokens: 0n,
            completionTokens: 0n,
            totalTokens: 0n,
            tokensPerSecond: 0,
          }),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(dialog.querySelector('[data-result="failed"]')).not.toBeNull()
    })
    const box = dialog.querySelector('[data-result="failed"]') as HTMLElement
    expect(box.textContent).toBe(full)
    expect(box).toHaveClass('border-destructive')
    expect(box).toHaveClass('whitespace-pre-wrap')
    expect(box).toHaveClass('break-all')
    expect(box.textContent).not.toContain('请求失败')
    expect(box.textContent).not.toContain('推理请求失败')
    expect(box.textContent).not.toContain('测试失败')
  })

  it('RPC 传输错误完整展示 detail，不带请求失败包装', async () => {
    const user = userEvent.setup({ delay: null })
    const detail =
      'transport: dial tcp 127.0.0.1:6450: connect: connection refused'
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: () => {
          throw new ConnectError(detail, Code.Unavailable)
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(dialog.querySelector('[data-result="failed"]')).not.toBeNull()
    })
    const box = dialog.querySelector('[data-result="failed"]') as HTMLElement
    expect(box.textContent).toBe(detail)
    expect(box).toHaveAttribute('role', 'alert')
    expect(box.textContent).not.toContain('请求失败')
    expect(box.textContent).not.toContain('推理请求失败')
  })

  it('后端失败但 message 为空时显示通用兜底', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => modelCatalog(),
        TestAccountInference: () =>
          create(TestAccountInferenceResponseSchema, {
            ok: false,
            message: '',
            reply: '',
            model: 'model-a',
            durationMs: 300n,
            promptTokens: 0n,
            completionTokens: 0n,
            totalTokens: 0n,
            tokensPerSecond: 0,
          }),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')
    const model = within(dialog).getByRole('combobox', { name: '模型' })
    await waitFor(() => {
      expect(model).toBeEnabled()
    })
    await user.click(within(dialog).getByRole('button', { name: '开始测试' }))

    await waitFor(() => {
      expect(dialog.querySelector('[data-result="failed"]')).not.toBeNull()
    })
    const box = dialog.querySelector('[data-result="failed"]') as HTMLElement
    expect(box.textContent?.trim()).toBe('测试失败')
  })

  it('模型目录为空：说清楚没有可选模型且无法提交', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => create(ListModelsResponseSchema, { models: [] }),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')

    expect(
      await within(dialog).findByText('这个平台没有可选模型')
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('combobox', { name: '模型' })
    ).toBeDisabled()
    expect(
      within(dialog).getByRole('button', { name: '开始测试' })
    ).toBeDisabled()
  })

  it('模型目录加载失败：显示错误且无法提交', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => {
          throw new Error('目录炸了')
        },
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')

    expect(
      await within(dialog).findByText('模型目录加载失败：目录炸了')
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('combobox', { name: '模型' })
    ).toBeDisabled()
    expect(
      within(dialog).getByRole('button', { name: '开始测试' })
    ).toBeDisabled()
  })

  it('模型目录加载中：显示加载状态且无法提交', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith(
      [account()],
      {
        ListModels: () => new Promise<never>(() => {}),
      },
      { credential: { inference: true } }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await expand(user)
    await user.click(await screen.findByRole('button', { name: '测试' }))
    const dialog = await screen.findByRole('dialog')

    expect(
      await within(dialog).findByText('正在加载模型目录')
    ).toBeInTheDocument()
    expect(
      within(dialog).getByRole('combobox', { name: '模型' })
    ).toBeDisabled()
    expect(
      within(dialog).getByRole('button', { name: '开始测试' })
    ).toBeDisabled()
  })
  it('账号表与凭据表的操作列都居中：两张表头、单元格与按钮容器都用共享操作列组件', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([account()])

    renderWithClient({ client, children: <UpstreamsPage /> })
    await expand(user)
    await screen.findByText('session:minimax')

    const actionHeads = screen.getAllByRole('columnheader', { name: '操作' })
    // 平台表、账号表、凭据表各一列操作表头
    expect(actionHeads).toHaveLength(3)
    for (const head of actionHeads) {
      expect(head.className).toContain('text-center')
      expect(head.className).not.toContain('text-right')
      expect(head).toHaveAttribute('data-slot', 'table-action-head')
    }

    for (const label of ['主账号', 'session:minimax']) {
      const row = screen.getByText(label).closest('tr')!
      const actionCell = within(row).getAllByRole('cell').at(-1)!
      expect(actionCell.className).toContain('text-center')
      expect(actionCell.className).not.toContain('text-right')
      expect(actionCell).toHaveAttribute('data-slot', 'table-action-cell')
      const container = actionCell.querySelector(':scope > div')
      expect(container?.className).toContain('justify-center')
      expect(container?.className).not.toContain('justify-end')
    }
  })
})
