import { create, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import {
  AddPlatformResponseSchema,
  BalanceSummarySchema,
  DeletePlatformResponseSchema,
  ListAccountsResponseSchema,
  ListCredentialsResponseSchema,
  ListPlatformKindsResponseSchema,
  ListPluginsResponseSchema,
  ListPublishedModelsResponseSchema,
  ListUpstreamsResponseSchema,
  OpenPlatformSchema,
  PlatformKindSchema,
  PluginCapability,
  PluginSchema,
  PluginState,
  ProviderPolicy,
  QuotaPluginFieldSchema,
  RefreshPlatformModelsResponseSchema,
  UpdatePlatformResponseSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { UpstreamsPage } from '@/features/upstreams/index'
import { PLATFORM_TEMPLATES } from '@/features/open-platforms/templates'
import { formatLocalMoment } from '@/lib/format'
import { mockAdminClient } from '@/test/mock-transport'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { useUpdatePlatform } from '@/features/open-platforms/api'
import { makeTestQueryClient, renderWithClient } from '@/test/render'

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

/** 服务端报的上次拉取时刻。 */
const FETCHED_AT = BigInt(Date.UTC(2026, 10, 3, 4, 0, 0))

/**
 * 服务端登记的两种方言：顺序与服务端那张表一样。
 *
 * 面板不写死这两条（清单是服务端给的），这里只是把服务端现在给的那两条摆上。
 */
function twoKinds() {
  return [
    create(PlatformKindSchema, {
      kind: 'api',
      label: 'API 开放平台',
      category: 'open',
      defaultBaseUrl: '',
    }),
    create(PlatformKindSchema, {
      kind: 'minimax',
      label: 'MiniMax Code',
      category: 'plugin',
      defaultBaseUrl: '',
    }),
  ]
}

/**
 * 模拟客户端平台：表里有行（能改能删），但不只是一个开放平台。
 */
function template(
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {}
): Upstream {
  const base: MessageInitShape<typeof UpstreamSchema> = {
    id: 'minimax',
    kind: 'minimax',
    label: 'MiniMax Code',
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: 1,
    hasEnabledAccount: true,
    pluginIds: ['minimax'],
    pluginRegistered: true,
    accounts: [],
  }
  return create(UpstreamSchema, Object.assign(base, overrides))
}

/** 表里的开放平台：能改能删。 */
function openPlatform(
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {}
): Upstream {
  const base: MessageInitShape<typeof UpstreamSchema> = {
    id: 'my-gateway',
    primaryId: 7n,
    kind: 'api',
    label: '我的中转站',
    state: UpstreamState.READY,
    policy: ProviderPolicy.SINGLE,
    policies: [ProviderPolicy.SINGLE],
    accountCount: 0,
    hasEnabledAccount: false,
    baseUrl: 'https://api.example.com/v1',
    bases: { responses: 'https://api.example.com/v1' },
    defaultProtocol: 'responses',
    platformEnabled: true,
        models: ['gpt-4o', 'claude-3'],
    modelsFetchedAtMs: FETCHED_AT,
    pluginIds: [],
    // 开放平台的目录归上游：卡片上有「刷新模型目录」。
    accounts: [],
  }
  return create(UpstreamSchema, Object.assign(base, overrides))
}

/** 一个只有平台列表的假客户端：其余请求按空答复。 */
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
    ListPlugins: () =>
      create(ListPluginsResponseSchema, {
        plugins: [
          create(PluginSchema, {
            id: 'minimax',
            label: 'MiniMax Code',
            state: PluginState.ACTIVE,
            capabilities: [PluginCapability.FORWARD],
          }),
        ],
      }),
    // 建平台时能选的类型：服务端现在给的那两条。
    ListPlatformKinds: () =>
      create(ListPlatformKindsResponseSchema, { kinds: twoKinds() }),
    // 删平台之前要扫一遍主路由模型：没有模型指向它才是平常那条路。
    ListPublishedModels: () =>
      create(ListPublishedModelsResponseSchema, { models: [] }),
    ...extra,
  })
}

/** 开放平台那一行。 */
function rowOf(name: string): HTMLElement {
  const cell = screen.getByText(name).closest('tr')
  if (!cell) throw new Error(`找不到 ${name} 那一行`)
  return cell
}

/**
 * 一个还没落定的 promise：把「清单还在加载」这一档摆稳，手后再放行。
 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** 打开某个平台的「编辑」弹窗。 */
async function openEdit(
  user: ReturnType<typeof userEvent.setup>,
  name: string
): Promise<HTMLElement> {
  await screen.findByText(name)
  await user.click(within(rowOf(name)).getByRole('button', { name: '编辑' }))
  return await screen.findByRole('dialog')
}

/**
 * 把一个新平台的三格填成能提交的。
 *
 * 三格都是必填的：那把保存按钮提前置灰的判据就是它们（地址空着就不发请求）。
 */
async function fillNewPlatform(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement
) {
  await user.type(within(dialog).getByLabelText('名字'), '我的中转站')
  await user.type(
    within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
    'https://api.example.com/v1'
  )
}

describe('面板上的开放平台', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('「新增平台」入口：填 id、名字、地址，发的是 AddPlatform', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: {
      id: string
      label: string
      baseUrl: string
      kind: string
      bases: Record<string, string>
      defaultProtocol: string
    }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
          bases: input.bases ?? {},
          defaultProtocol: input.defaultProtocol ?? '',
        })
        return create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )

    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('名字'), '我的中转站')
    await user.type(
      within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          id: 'api-example',
          label: '我的中转站',
          baseUrl: 'https://api.example.com/v1',
          kind: 'api',
          bases: { responses: 'https://api.example.com/v1' },
          defaultProtocol: 'responses',
        },
      ])
    })
  })

  it('新建平台：选类型不预填地址，自己填后请求带 bases', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: {
      id: string
      label: string
      baseUrl: string
      kind: string
      bases: Record<string, string>
      defaultProtocol: string
    }[] = []
    const client = clientWith([], {
      // 服务端给的类型清单：七牛云这一类有默认地址。
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, {
          kinds: [
            ...twoKinds(),
            create(PlatformKindSchema, {
              kind: 'qiniu',
              label: '七牛云',
              category: 'open',
              defaultBaseUrl: 'https://api.qnaigc.com/v1',
            }),
          ],
        }),
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'minimax',
              label: 'MiniMax Code',
              state: PluginState.ACTIVE,
            }),
          ],
        }),
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
          bases: input.bases ?? {},
          defaultProtocol: input.defaultProtocol ?? '',
        })
        return create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')
    // 类型选七牛云：地址不预填，两个协议格都空着；插件按地址匹配，弹窗里没有控件。
    await user.click(within(dialog).getByRole('combobox', { name: '类型' }))
    await user.click(await screen.findByRole('option', { name: '七牛云' }))
    expect(within(dialog).getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue('')
    await user.type(within(dialog).getByLabelText('名字'), '我的七牛')
    await user.type(
      within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.qnaigc.com/v1'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 填的那一格在请求体里，默认协议自动是 responses；插件那一格不出现（AddPlatform 不带它）。
    expect(sent[0].baseUrl).toBe('https://api.qnaigc.com/v1')
    expect(sent[0].bases).toEqual({ responses: 'https://api.qnaigc.com/v1' })
    expect(sent[0].defaultProtocol).toBe('responses')
    expect(sent[0].kind).toBe('qiniu')
    expect(sent[0]).not.toHaveProperty('quotaPlugin')
  })

  it('新增成功：弹窗关掉', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([], {
      AddPlatform: (input) =>
        create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    await fillNewPlatform(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('新建填了模型接口 URL：AddPlatform 请求体带 modelsUrl', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { modelsUrl?: string }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push(input)
        return create(AddPlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })
    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')
    await fillNewPlatform(user, dialog)
    await user.type(
      within(dialog).getByLabelText('模型接口 URL'),
      'https://api.example.com/custom-models'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 弹窗填的那一格必须落进请求体：api 层（useAddPlatform）不许把它丢掉。
    expect(sent[0].modelsUrl).toBe('https://api.example.com/custom-models')
  })

  it('改平台填了模型接口 URL：UpdatePlatform 请求体带新值；清空则带空串', async () => {
    const user = userEvent.setup({ delay: null })
    const custom = 'https://api.example.com/custom-models'
    const sent: { modelsUrl?: string }[] = []
    const client = clientWith([openPlatform()], {
      UpdatePlatform: (input) => {
        sent.push(input)
        return create(UpdatePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })
    await screen.findByText('我的中转站')

    // 第一次：填新值保存。
    const first = await openEdit(user, '我的中转站')
    const urlInput = within(first).getByLabelText('模型接口 URL')
    await user.type(urlInput, custom)
    await user.click(within(first).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0].modelsUrl).toBe(custom)

    // 第二次：清空整格再保存。空串是「清空走默认」，不是不发这一格——
    // 不发这一格的话服务端那份旧值会留着。
    const again = await openEdit(user, '我的中转站')
    await user.clear(within(again).getByLabelText('模型接口 URL'))
    await user.click(within(again).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1].modelsUrl).toBe('')
  })

  it('面板放行了、服务端仍然拒：它那句话原样显示，弹窗不关', async () => {
    const user = userEvent.setup({ delay: null })
    // 三格在面板这一侧都是合法的：这条错误只有服务端知道（它认得的比面板多）。
    // 面板只负责把服务端那句话摆出来，不替它另写一句。
    const client = clientWith([], {
      AddPlatform: () => {
        throw new ConnectError('这个地址上游不认', Code.InvalidArgument)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    await fillNewPlatform(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    // 服务端那句话原样显示。
    expect(
      await within(dialog).findByText(/参数不合法：这个地址上游不认/)
    ).toBeInTheDocument()
    // 弹窗不关：还得改。
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('开放平台显示模型目录；地址不显示；地址对不上插件就没有插件那一行', async () => {
    const client = clientWith(
      [template(), openPlatform()],
      {
        // 登记的插件声明的地址对不上这个平台的地址：没有额度接口，卡片上
        // 不摆插件行、不报错。
        ListPlugins: () =>
          create(ListPluginsResponseSchema, {
            plugins: [
              create(PluginSchema, {
                id: 'minimax',
                label: 'MiniMax Code',
                state: PluginState.ACTIVE,
              }),
              create(PluginSchema, {
                id: 'qiniu',
                label: '七牛云资源包',
                state: PluginState.ACTIVE,
                fields: [
                  create(QuotaPluginFieldSchema, {
                    name: 'account',
                    label: '额度 Cookie',
                    secret: true,
                  }),
                ],
              }),
            ],
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')

    // 地址：卡片上不显示。
    expect(
      screen.queryByText('https://api.example.com/v1')
    ).not.toBeInTheDocument()
    // 模型目录：第一行模型数、第二行更新时间。
    expect(screen.getByText('2 个模型')).toBeInTheDocument()
    expect(
      screen.getByText(formatLocalMoment(FETCHED_AT))
    ).toBeInTheDocument()
    // 插件行没有了：匹配按地址说话，对不上就不显示、不提示。
    expect(screen.queryByText(/额度插件/)).not.toBeInTheDocument()

    // 开放平台能改能删。
    const open = rowOf('我的中转站')
    expect(
      within(open).getByRole('button', { name: '编辑' })
    ).toBeInTheDocument()
    expect(
      within(open).getByRole('button', { name: '删除' })
    ).toBeInTheDocument()

    // 模拟客户端：没有地址，同样没有插件这一行。
    const tmpl = rowOf('MiniMax Code')
    expect(
      within(tmpl).queryByText(/https?:\/\//)
    ).not.toBeInTheDocument()
    expect(
      within(tmpl).queryByText(/额度插件/)
    ).not.toBeInTheDocument()
    // 但表里有它这一行：能改能删。
    expect(
      within(tmpl).getByRole('button', { name: '编辑' })
    ).toBeInTheDocument()
    expect(
      within(tmpl).getByRole('button', { name: '删除' })
    ).toBeInTheDocument()
  })

  it('模型目录显示模型数：数的是平台上那份', async () => {
    const client = clientWith([
      openPlatform({
        models: ['a', 'b', 'c'],
        modelsFetchedAtMs: 0n,
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.getByText('3 个模型')).toBeInTheDocument()
  })

  it('没拉过：模型数照写，更新时间用占位横线也不写 1970', async () => {
    const client = clientWith([openPlatform({ modelsFetchedAtMs: 0n })])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.getByText('2 个模型')).toBeInTheDocument()
    expect(screen.getByText('更新时间：—')).toBeInTheDocument()
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument()
  })

  it('拉过：显示服务端给的上次拉取时刻', async () => {
    const client = clientWith([openPlatform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.getByText('2 个模型')).toBeInTheDocument()
    expect(screen.getByText(formatLocalMoment(FETCHED_AT))).toBeInTheDocument()
  })

  it('改平台：发的是 UpdatePlatform，带的是整单', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: Record<string, unknown>[] = []
    const client = clientWith([openPlatform({ headers: [{ name: 'x-env', value: '{session-id}' }] })], {
      UpdatePlatform: (input) => {
        sent.push({ ...(input as unknown as Record<string, unknown>) })
        return create(UpdatePlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    // 现在的那几格都填着：整单提交要的就是它们。
    expect(within(dialog).getByLabelText('名字')).toHaveValue('我的中转站')
    expect(within(dialog).getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue(
      'https://api.example.com/v1'
    )
    // 路由地址在这一单里可改：没改就不带 routeAddress（整单逐字段对时看得到）。
    expect(within(dialog).getByLabelText('路由地址')).toHaveValue('my-gateway')
    expect(within(dialog).getByLabelText('路由地址')).toBeEnabled()
    // 目录不由用户管：弹窗里没有开关也没有文本域。
    expect(
      within(dialog).queryByRole('switch', { name: '自动拉模型目录' })
    ).not.toBeInTheDocument()
    expect(within(dialog).queryByLabelText('模型目录')).not.toBeInTheDocument()

    await user.clear(within(dialog).getByLabelText('名字'))
    await user.type(within(dialog).getByLabelText('名字'), '新的名字')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(sent).toHaveLength(1)
    })
    // 整单就这几格：模型目录不由用户管，不许发过去；注入头按服务端那份原样带过去。
    expect(sent[0]).toMatchObject({
      primaryId: 7n,
      label: '新的名字',

      modelsUrl: '',
      headers: { items: [{ name: 'x-env', value: '{session-id}' }] },
    })
    // 逐键对：请求体里只有上面那几格（目录那两格不在其中）。
    expect(
      Object.keys(sent[0])
        .filter((key) => key !== '$typeName')
        .sort()
    ).toEqual(['headers', 'id', 'label', 'modelsUrl', 'primaryId'])
  })

  it('改平台路由地址：API 收到 primaryId 与 routeAddress，列表按新 id 更新', async () => {
    const user = userEvent.setup({ delay: null })
    const rows: Upstream[] = [openPlatform()]
    const sent: { primaryId?: bigint; routeAddress?: string }[] = []
    const client = clientWith(rows, {
      UpdatePlatform: (input) => {
        sent.push({ primaryId: input.primaryId, routeAddress: input.routeAddress })
        const renamed = openPlatform({
          id: input.routeAddress ?? 'my-gateway',
          label: input.label ?? '',
        })
        rows[0] = renamed
        return create(UpdatePlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: renamed.id,
            label: renamed.label,
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')
    const routing = within(dialog).getByLabelText('路由地址')
    await user.clear(routing)
    await user.type(routing, 'renamed-gateway')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sent).toEqual([{ primaryId: 7n, routeAddress: 'renamed-gateway' }]))

    // 列表已 refetch 到改名后的行：再进编辑弹窗，路由地址是新值。
    const again = await openEdit(user, '我的中转站')
    expect(within(again).getByLabelText('路由地址')).toHaveValue('renamed-gateway')
  })

  it('改平台：开关没动过就不发这一格，动了才带', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: (boolean | undefined)[] = []
    const client = clientWith([openPlatform()], {
      UpdatePlatform: (input) => {
        // optional bool 的「没给」与「给了 false」不是一回事：这里抄原值，不补默认。
        sent.push(input.traitsFromCommon)
        return create(UpdatePlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    // 第一次：只改名字，开关没碰过。
    const dialog = await openEdit(user, '我的中转站')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toBeUndefined()

    // 第二次：拨开开关。
    const again = await openEdit(user, '我的中转站')
    await user.click(
      within(again).getByRole('switch', { name: '自动填充模型参数' })
    )
    await user.click(within(again).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toBe(true)
  })

  it('改平台没改方言：请求里没有 kind（整份入参逐字段对）', async () => {
    const user = userEvent.setup({ delay: null })
    // 把 UpdatePlatform 的入参整份抄下来逐字段对：没改方言就不带 kind，
    // 面板多带一格就是发错了。
    const sent: Record<string, unknown>[] = []
    const client = clientWith([openPlatform()], {
      UpdatePlatform: (input) => {
        const whole: Record<string, unknown> = {
          id: input.id ?? '',
          primaryId: input.primaryId,
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
        }
        // 弹窗那一单整个递下来的话，这里会多出这一格。
        if ('kind' in (input as object)) {
          whole.kind = (input as unknown as Record<string, unknown>).kind
        }
        sent.push(whole)
        return create(UpdatePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toEqual({
      id: '',
      primaryId: 7n,
      label: '我的中转站',
      baseUrl: '',
    })
    // 多一格都不行。
    expect(sent[0]).not.toHaveProperty('kind')
  })

  it('改平台时 kind 不可改：下拉禁用，UpdatePlatform 请求体不带 kind', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: Record<string, unknown>[] = []
    const client = clientWith([openPlatform()], {
      UpdatePlatform: (input) => {
        sent.push({ ...(input as unknown as Record<string, unknown>) })
        return create(UpdatePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')
    const kind = within(dialog).getByRole('combobox', { name: '类型' })
    await waitFor(() => expect(kind).toHaveTextContent('API 开放平台'))
    expect(kind).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).not.toHaveProperty('kind')
  })

  it('改平台：插件注册平台的方言只有只读展示，没有 Select，提交不带 kind', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: Record<string, unknown>[] = []
    const client = clientWith([template()], {
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, {
          kinds: [
            ...twoKinds(),
            create(PlatformKindSchema, {
              kind: 'minimax',
              label: 'MiniMax Code',
              category: 'plugin',
            }),
          ],
        }),
      UpdatePlatform: (input) => {
        sent.push({ ...(input as unknown as Record<string, unknown>) })
        return create(UpdatePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, 'MiniMax Code')
    expect(within(dialog).getByText('类型：MiniMax Code')).toBeInTheDocument()
    expect(
      within(dialog).queryByRole('combobox', { name: '类型' })
    ).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).not.toHaveProperty('kind')
  })
  it('改平台失败：弹窗里显示服务端那句话，弹窗不关', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()], {
      UpdatePlatform: () => {
        throw new ConnectError(
          '这个 id 是代码里的平台，改不了',
          Code.FailedPrecondition
        )
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    // 服务端那句话原样显示在弹窗里。
    expect(
      await within(dialog).findByText(/这个 id 是代码里的平台，改不了/)
    ).toBeInTheDocument()
    // 弹窗不关：还得改。
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('改成功：弹窗关掉', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()], {
      UpdatePlatform: () =>
        create(UpdatePlatformResponseSchema, {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('改平台：请求里没有目录那几格（模型目录不由用户管）', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: Record<string, unknown>[] = []
    const client = clientWith([openPlatform({ headers: [{ name: 'x-env', value: '{session-id}' }] })], {
      UpdatePlatform: (input) => {
        // 整份入参抄下来：目录那两格要是被面板带上了，这里就看得见。
        sent.push({ ...(input as unknown as Record<string, unknown>) })
        return create(UpdatePlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(sent).toHaveLength(1))
    // 注入头按服务端那份整份带过去，不是只在键白名单里补一个名字。
    expect(sent[0]).toMatchObject({
      headers: { items: [{ name: 'x-env', value: '{session-id}' }] },
    })
    // 逐键对：目录那两格（目录清单与自动拉开关）都不在请求体里；modelsUrl 是
    // 编辑整单里的一格（行上没有 = 空串，空串 = 清空走默认），它在。
    expect(
      Object.keys(sent[0])
        .filter((key) => key !== '$typeName')
        .sort()
    ).toEqual(['headers', 'id', 'label', 'modelsUrl', 'primaryId'])
  })

  it('刷新模型目录：发的是 RefreshPlatformModels，成功不额外提示', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      RefreshPlatformModels: (input) => {
        sent.push(input.platformId ?? '')
        return create(RefreshPlatformModelsResponseSchema, {
          ok: true,
          models: ['a', 'b', 'c'],
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', {
        name: '刷新模型目录',
      })
    )

    await waitFor(() => {
      expect(sent).toEqual(['my-gateway'])
    })
    // 成功不另说一句：目录与更新时间本身就是回执。
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
    expect(screen.queryByText(/刷新：/)).not.toBeInTheDocument()
    expect(screen.queryByText(/已刷新/)).not.toBeInTheDocument()
  })

  it('刷新失败：弹框显示服务端给的原因', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()], {
      RefreshPlatformModels: () =>
        create(RefreshPlatformModelsResponseSchema, {
          ok: false,
          message: '拉不到模型目录：还没有能用的 API key',
        }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', {
        name: '刷新模型目录',
      })
    )

    await waitFor(() => expect(toastError).toHaveBeenCalled())
    expect(String(toastError.mock.calls[0][0])).toContain(
      '拉不到模型目录：还没有能用的 API key'
    )
    expect(
      screen.queryByText(/拉不到模型目录：还没有能用的 API key/)
    ).not.toBeInTheDocument()
  })

  it('删平台：先确认，确认后发 DeletePlatform', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([openPlatform()], {
      DeletePlatform: (input) => {
        sent.push(input.id ?? '')
        return create(DeletePlatformResponseSchema, {
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 删之前要先扫主路由引用：扫完了删除入口才开。
    const del = within(rowOf('我的中转站')).getByRole('button', { name: '删除' })
    await waitFor(() => expect(del).toBeEnabled())
    await user.click(del)

    // 先确认：确认框里说的是这个平台。
    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText(/我的中转站/)).toBeInTheDocument()
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(sent).toEqual(['my-gateway'])
    })
  })

  it('删平台失败：显示服务端那句话', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()], {
      // 失败是一次 Connect 错误（这一族方法没有 ok / message 两格）。
      DeletePlatform: () => {
        throw new ConnectError(
          '这个平台正被主路由引用：my-gateway',
          Code.FailedPrecondition
        )
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    const del = within(rowOf('我的中转站')).getByRole('button', { name: '删除' })
    await waitFor(() => expect(del).toBeEnabled())
    await user.click(del)
    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    // 服务端那句话显示出来。
    await waitFor(() => {
      expect(toastError).toHaveBeenCalled()
    })
    expect(String(toastError.mock.calls[0][0])).toContain('正被主路由引用')
  })

  it('平台名字下面不显示额度：账号表里的额度列才有摘要', async () => {
    const client = clientWith(
      [
        openPlatform({
          id: 'with-quota',
          label: '有额度的',
          quotaPluginId: 'qiniu',
          quotaPluginLabel: '七牛云资源包',
          quota: create(UpstreamQuotaSchema, {
            quotaState: 'ok',
            balance: create(BalanceSummarySchema, {
              available: 1200,
              unit: 'credits',
            }),
          }),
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
              }),
              create(PluginSchema, {
                id: 'qiniu',
                label: '七牛云资源包',
                state: PluginState.ACTIVE,
                fields: [
                  create(QuotaPluginFieldSchema, {
                    name: 'account',
                    label: '额度 Cookie',
                    secret: true,
                  }),
                ],
              }),
            ],
          }),
      }
    )

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('有额度的')
    // 平台名字下面不写额度：插件名、状态、数字都不出现。
    expect(
      within(rowOf('有额度的')).queryByText(
        /额度：|七牛云资源包|1,200 点|未知/
      )
    ).toBeNull()
  })

  it('选一条模板：id、名字、地址三格被填上，提交带的是这三格', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; label: string; baseUrl: string; kind: string }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
        })
        return create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    // 88 条里挑一条：先搜（空串不显示候选），再点。
    await user.type(within(dialog).getByLabelText('搜模板'), 'deepseek')
    const list = within(dialog).getByRole('group', { name: '模板列表' })
    await user.click(within(list).getByRole('button', { name: /DeepSeek/ }))

    // 三格被模板填上了。
    // 模板填了类型/名字/地址；id 不摆，由地址生成。
    expect(within(dialog).queryByLabelText('路由地址')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('combobox', { name: '类型' })).toHaveTextContent(
      'API 开放平台'
    )
    expect(within(dialog).getByLabelText('名字')).toHaveValue('DeepSeek')
    expect(within(dialog).getByLabelText('OpenAI 兼容地址（responses）')).toHaveValue(
      'https://api.deepseek.com/v1'
    )

    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          id: 'api-deepseek',
          label: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          kind: 'api',
        },
      ])
    })
  })

  it('选完模板还能改那三格：改完提交的是改过的', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; label: string; baseUrl: string; kind: string }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
        })
        return create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('搜模板'), 'deepseek')
    const list = within(dialog).getByRole('group', { name: '模板列表' })
    await user.click(within(list).getByRole('button', { name: /DeepSeek/ }))

    // 模板填的三格都能改：模板是起点。
    await user.clear(within(dialog).getByLabelText('OpenAI 兼容地址（responses）'))
    await user.type(
      within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.my-deepseek.com/v1'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          id: 'api-my-deepseek',
          label: 'DeepSeek',
          baseUrl: 'https://api.my-deepseek.com/v1',
          kind: 'api',
        },
      ])
    })
  })

  it('搜模板：输入 deep，只剩含 deep 的条目', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    // 搜索框为空时不显示候选。
    expect(
      within(dialog).queryByRole('group', { name: '模板列表' })
    ).not.toBeInTheDocument()

    await user.type(within(dialog).getByLabelText('搜模板'), 'deep')
    const list = within(dialog).getByRole('group', { name: '模板列表' })
    // 只剩含 deep 的两条。
    expect(within(list).getAllByRole('button')).toHaveLength(2)
    expect(
      within(list).getByRole('button', { name: /DeepInfra/ })
    ).toBeInTheDocument()
    expect(
      within(list).getByRole('button', { name: /DeepSeek/ })
    ).toBeInTheDocument()
    // 别的条目被过滤掉了。
    expect(
      within(list).queryByRole('button', { name: /OpenAI/ })
    ).not.toBeInTheDocument()
  })

  it('不选模板直接手填：也能加上', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; label: string; baseUrl: string; kind: string }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
        })
        return create(AddPlatformResponseSchema, {
          platform: create(OpenPlatformSchema, {
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          }),
        })
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    // 模板表在那儿，手填这条路照样走。
    await user.type(within(dialog).getByLabelText('名字'), '我的中转站')
    await user.type(
      within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          id: 'api-example',
          label: '我的中转站',
          baseUrl: 'https://api.example.com/v1',
          kind: 'api',
        },
      ])
    })
  })

  it('id 撞了：服务端说已经有这个平台了，那句话显示在表单里，弹窗不关', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([], {
      AddPlatform: () => {
        throw new ConnectError('已经有这个平台了', Code.AlreadyExists)
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    // 面板那份清单里没有 deepseek（它是别人刚建的）：挡不住，服务端来说。
    await fillNewPlatform(user, dialog)
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    // 服务端那句话照原样显示（describeError 给这一档加的前缀）。
    expect(
      await within(dialog).findByText(/资源已存在：已经有这个平台了/)
    ).toBeInTheDocument()
    // 弹窗不关：还得改。
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

/**
 * 建平台时能选的那一格：类型（方言）。
 *
 * 选项全部来自服务端（ListPlatformKinds）：面板不写死 openai / anthropic 这两条。
 * 清单没到手就不放行提交 —— 不猜一个默认值发上去。
 */
describe('建平台时能选类型', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('默认选第一条；改成插件平台那一条后提交，kind 是那一条', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { id: string; label: string; baseUrl: string; kind: string }[] = []
    const client = clientWith([], {
      AddPlatform: (input) => {
        sent.push({
          id: input.id ?? '',
          label: input.label ?? '',
          baseUrl: input.baseUrl ?? '',
          kind: input.kind ?? '',
        })
        return create(AddPlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    // 清单到手后默认选第一条：显示的是它自己的名字，不是 id。
    const kind = within(dialog).getByRole('combobox', { name: '类型' })
    await waitFor(() => expect(kind).toHaveTextContent('API 开放平台'))

    // 改成插件平台那一条：平台行由 kind 标识，路由地址就是这个 kind。
    await user.click(kind)
    await user.click(
      await screen.findByRole('option', { name: 'MiniMax Code' })
    )
    expect(kind).toHaveTextContent('MiniMax Code')
    // 插件平台行没有 bases 那两格。
    expect(
      within(dialog).queryByLabelText('OpenAI 兼容地址（responses）')
    ).not.toBeInTheDocument()

    await user.clear(within(dialog).getByLabelText('名字'))
    await user.type(within(dialog).getByLabelText('名字'), '我的中转站')
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    await waitFor(() => {
      expect(sent).toEqual([
        {
          id: 'minimax',
          label: '我的中转站',
          baseUrl: '',
          kind: 'minimax',
        },
      ])
    })
  })

  it('选类型不预填地址：默认地址不再占位，换到插件平台就没有 bases 那两格', async () => {
    const user = userEvent.setup({ delay: null })
    const kinds = [
      create(PlatformKindSchema, {
        kind: 'api',
        label: 'API 开放平台',
        category: 'open',
        defaultBaseUrl: 'https://gw.example.com/v1',
      }),
      create(PlatformKindSchema, {
        kind: 'minimax',
        label: 'MiniMax Code',
        category: 'plugin',
        defaultBaseUrl: '',
      }),
    ]
    const client = clientWith([], {
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, { kinds }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    // 默认选中第一条：地址格空着，类型的默认地址不替用户填。
    const address = within(dialog).getByLabelText('OpenAI 兼容地址（responses）')
    await waitFor(() =>
      expect(within(dialog).getByRole('combobox', { name: '类型' })).toHaveTextContent(
        'API 开放平台'
      )
    )
    expect(address).toHaveValue('')

    // 换成插件平台：bases 那两格不摆了。
    await user.click(within(dialog).getByRole('combobox', { name: '类型' }))
    await user.click(
      await screen.findByRole('option', { name: 'MiniMax Code' })
    )
    expect(
      within(dialog).queryByLabelText('OpenAI 兼容地址（responses）')
    ).not.toBeInTheDocument()
  })

  it('地址是用户自己敲的：换类型时不覆盖它', async () => {
    const user = userEvent.setup({ delay: null })
    const kinds = [
      create(PlatformKindSchema, {
        kind: 'api',
        label: 'API 开放平台',
        category: 'open',
        defaultBaseUrl: 'https://gw.example.com/v1',
      }),
      create(PlatformKindSchema, {
        kind: 'other-api',
        label: '另一种 API 平台',
        category: 'open',
        defaultBaseUrl: 'https://anthropic.example.com/v1',
      }),
    ]
    const client = clientWith([], {
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, { kinds }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    const address = within(dialog).getByLabelText('OpenAI 兼容地址（responses）')
    await waitFor(() =>
      expect(within(dialog).getByRole('combobox', { name: '类型' })).toHaveTextContent(
        'API 开放平台'
      )
    )
    await user.type(address, 'https://my-own.example.com/v1')

    // 换一条类型：敲过的地址是用户的值，不覆盖。
    await user.click(within(dialog).getByRole('combobox', { name: '类型' }))
    await user.click(
      await screen.findByRole('option', { name: '另一种 API 平台' })
    )
    expect(address).toHaveValue('https://my-own.example.com/v1')
  })

  it('类型清单取不到：选择禁用、说原因，保存禁用，不发请求', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: string[] = []
    const client = clientWith([], {
      ListPlatformKinds: () => {
        throw new ConnectError('问不到', Code.Unavailable)
      },
      AddPlatform: (input) => {
        sent.push(input.kind ?? '')
        return create(AddPlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    const kind = within(dialog).getByRole('combobox', { name: '类型' })
    await waitFor(() => expect(kind).toBeDisabled())
    // 取不到的原因照服务端/传输层那句话显示。
    expect(within(dialog).getByText(/类型清单取不到：网关不可用/)).toBeInTheDocument()

    // 填了别的格也不许提交：类型这一格没有值，发上去等于替用户选了一种。
    const save = within(dialog).getByRole('button', { name: '加上' })
    expect(save).toBeDisabled()
    await user.click(save)

    expect(sent).toEqual([])
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('清单还没到手：编辑弹窗与卡片都不显示类型这一行', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform({ kind: 'anthropic' })], {
      // 一直不回来：清单就是「加载中」那一档。
      ListPlatformKinds: () => new Promise(() => {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')

    // 同一份数据两处说法得一样：弹窗与卡片都不掘这一行，不把 raw kind 摆上去。
    expect(within(dialog).queryByText(/类型：/)).not.toBeInTheDocument()
    expect(screen.queryByText(/类型：/)).not.toBeInTheDocument()
  })

  it('平台没有类型：编辑弹窗也不掘这一行', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform({ kind: '' })])

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')

    // 空串不是一种类型：没有可说的事。
    expect(within(dialog).queryByText(/类型：/)).not.toBeInTheDocument()
  })

  it('清单到手但一条也没有：说没有能选的类型，不说还在加载', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([], {
      ListPlatformKinds: () =>
        create(ListPlatformKindsResponseSchema, { kinds: [] }),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    // 清单已经到手了：不能再说「还在加载」。占位符与下面那句是同一处给的话。
    expect(
      await within(dialog).findByText('没有能选的类型')
    ).toBeInTheDocument()
    expect(within(dialog).queryByText(/还在加载/)).not.toBeInTheDocument()
    // 一个都没得选：保存仍然禁用。
    expect(within(dialog).getByRole('button', { name: '加上' })).toBeDisabled()
  })

  it('类型清单还在加载：选择与保存都禁用，不显示占位的类型名', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([], {
      // 一直不回来：清单就是「加载中」那一档。
      ListPlatformKinds: () => new Promise(() => {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    const kind = within(dialog).getByRole('combobox', { name: '类型' })
    expect(kind).toBeDisabled()
    expect(within(dialog).getByText('类型清单还在加载')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '加上' })).toBeDisabled()
    // 清单没到的时候不猜一种类型出来，也不写「未选」「未知」这种占位。
    expect(within(dialog).queryByText(/未选|未知/)).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('option')).not.toBeInTheDocument()
  })

  it('填过的地址不被默认地址覆盖：清单到手也不动', async () => {
    const user = userEvent.setup({ delay: null })
    // 清单晚一点才回来：这样才能在清单没到手的时候先把地址填上。
    const kindsGate = deferred<MessageShape<typeof ListPlatformKindsResponseSchema>>()
    const client = clientWith([], {
      ListPlatformKinds: () => kindsGate.promise,
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(await screen.findByRole('button', { name: '新增平台' }))
    const dialog = await screen.findByRole('dialog')

    // 清单还没到就先把地址填上。
    const address = within(dialog).getByLabelText('OpenAI 兼容地址（responses）')
    await user.type(address, 'https://mine.example.com/v1')
    expect(address).toHaveValue('https://mine.example.com/v1')

    // 清单到手：只补没填过的那几格，用户填过的地址不许改。
    kindsGate.resolve(
      create(ListPlatformKindsResponseSchema, {
        kinds: [
          create(PlatformKindSchema, {
            kind: 'api',
            label: 'API 开放平台',
            defaultBaseUrl: 'https://gw.example.com/v1',
          }),
        ],
      })
    )
    await waitFor(() =>
      expect(
        within(dialog).getByRole('combobox', { name: '类型' })
      ).toHaveTextContent('API 开放平台')
    )
    expect(address).toHaveValue('https://mine.example.com/v1')
  })

  it('改平台：开放平台的 kind 下拉禁用显示，默认选中当前 kind', async () => {
    const user = userEvent.setup({ delay: null })
    const client = clientWith([openPlatform()])

    renderWithClient({ client, children: <UpstreamsPage /> })

    const dialog = await openEdit(user, '我的中转站')

    const kind = within(dialog).getByRole('combobox', { name: '类型' })
    await waitFor(() => expect(kind).toHaveTextContent('API 开放平台'))
    expect(kind).toBeDisabled()
    expect(within(dialog).queryByText(/类型：/)).not.toBeInTheDocument()
  })

  it('平台卡片：不再显示类型与地址', async () => {
    const client = clientWith([openPlatform({ kind: 'anthropic' })])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.queryByText(/类型：/)).not.toBeInTheDocument()
    expect(screen.queryByText('https://api.example.com/v1')).not.toBeInTheDocument()
  })

  it('卡片上没有其它格被顺带刪掉：模型目录还在', async () => {
    const client = clientWith([
      openPlatform({ kind: 'newlang' }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.getByText('2 个模型')).toBeInTheDocument()
  })

  it('卡片上没有其它格被顺带刪掉：清单没到手时模型目录仍显示', async () => {
    const client = clientWith([openPlatform()], {
      ListPlatformKinds: () => new Promise(() => {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    expect(screen.getByText('2 个模型')).toBeInTheDocument()
    expect(screen.queryByText(/类型：/)).not.toBeInTheDocument()
  })
})

describe('刷新模型目录按钮看 manualRefreshDisabled', () => {
  it('开放平台和普通插件平台都摆，禁止手动刷新的不摆', async () => {
    // 目录由宿主刷新，插件平台与开放平台都摆这个按钮；只有服务端这一格
    // 为 true 的行不摆（不是禁用，是不渲染）。
    const client = clientWith([
      openPlatform({
        id: 'qiniu',
        kind: 'qiniu',
        label: '七牛',
      }),
      openPlatform({
        id: 'opencode-go',
        kind: 'openai',
        label: '自建中转',
      }),
      // 普通插件平台：宿主接管刷新，也摆这个按钮。
      template({ id: 'minimax', label: 'MiniMax Code' }),
      template({
        id: 'no-refresh',
        label: '禁止刷新的平台',
        manualRefreshDisabled: true,
      }),
    ])

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('七牛')
    await waitFor(() => {
      expect(
        within(rowOf('七牛')).getByRole('button', {
          name: '刷新模型目录',
        })
      ).toBeInTheDocument()
    })
    expect(
      within(rowOf('自建中转')).getByRole('button', {
        name: '刷新模型目录',
      })
    ).toBeInTheDocument()
    expect(
      within(rowOf('MiniMax Code')).getByRole('button', {
        name: '刷新模型目录',
      })
    ).toBeInTheDocument()
    expect(
      within(rowOf('禁止刷新的平台')).queryByRole('button', {
        name: '刷新模型目录',
      })
    ).not.toBeInTheDocument()
    // 不解释为什么没有这个按钮。
    expect(screen.queryByText(/不能刷新|不支持刷新/)).not.toBeInTheDocument()
  })

  it('类型清单没到手也不影响这个按钮：它是平台自己那一格说了算', async () => {
    const client = clientWith([openPlatform()], {
      ListPlatformKinds: () => new Promise(() => {}),
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    // 以前这一档摆的是禁用按钮加「类型清单还在加载」——清单与这个按钮已无关。
    expect(
      within(rowOf('我的中转站')).getByRole('button', {
        name: '刷新模型目录',
      })
    ).toBeEnabled()
    expect(screen.queryByText(/类型清单还在加载/)).not.toBeInTheDocument()
  })
})

describe('平台模板表', () => {
  it('88 条，id 不重复，都符合 id 的形状', () => {
    expect(PLATFORM_TEMPLATES).toHaveLength(88)

    const ids = PLATFORM_TEMPLATES.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)

    for (const item of PLATFORM_TEMPLATES) {
      // id 是客户端地址里的一段，形状与服务端那套规则一样。
      expect(item.id).toMatch(/^[a-z0-9][a-z0-9-]{0,30}$/)
      expect(item.label).not.toBe('')
      expect(item.baseUrl).toMatch(/^https:\/\//)
    }
  })
})

/**
 * 提交完不能只改本地缓存，要真的再问服务端一次。
 *
 * 这里让假客户端的答复跟着变（加进去了 / 改名了 / 删掉了）：只有提交之后
 * 重新请求过 ListUpstreams，界面才会变成新样子。少了那一步，断言里看到的
 * 就还是提交前那一份 —— 也就是「改完看不见，得手动刷页面」。
 */
describe('改完平台，列表当场重取', () => {
  it('加平台成功：重取列表，新的那一行出现', async () => {
    const user = userEvent.setup({ delay: null })
    const rows: Upstream[] = []
    let listCalls = 0
    const client = clientWith([], {
      ListUpstreams: () => {
        listCalls += 1
        return create(ListUpstreamsResponseSchema, { upstreams: [...rows] })
      },
      AddPlatform: (input) => {
        rows.push(
          openPlatform({
            id: input.id ?? '',
            label: input.label ?? '',
            baseUrl: input.baseUrl ?? '',
          })
        )
        return create(AddPlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await user.click(
      await screen.findByRole('button', { name: '新增平台' })
    )
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('名字'), '我的中转站')
    await user.type(
      within(dialog).getByLabelText('OpenAI 兼容地址（responses）'),
      'https://api.example.com/v1'
    )
    await user.click(within(dialog).getByRole('button', { name: '加上' }))

    // 第一次是进页面时取的，第二次是提交完之后重新取的。
    await waitFor(() => {
      expect(listCalls).toBe(2)
    })
    expect(await screen.findByText('我的中转站')).toBeInTheDocument()
  })

  it('改平台成功：重取列表，那一行换成新名字', async () => {
    const user = userEvent.setup({ delay: null })
    const rows: Upstream[] = [openPlatform()]
    let listCalls = 0
    const client = clientWith(rows, {
      ListUpstreams: () => {
        listCalls += 1
        return create(ListUpstreamsResponseSchema, { upstreams: [...rows] })
      },
      UpdatePlatform: (input) => {
        rows[0] = openPlatform({ label: input.label ?? '' })
        return create(UpdatePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    await user.click(
      within(rowOf('我的中转站')).getByRole('button', { name: '编辑' })
    )
    const dialog = await screen.findByRole('dialog')
    await user.clear(within(dialog).getByLabelText('名字'))
    await user.type(within(dialog).getByLabelText('名字'), '新的名字')
    await user.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(listCalls).toBe(2)
    })
    expect(await screen.findByText('新的名字')).toBeInTheDocument()
    expect(screen.queryByText('我的中转站')).not.toBeInTheDocument()
  })

  it('删平台成功：重取列表，那一行消失', async () => {
    const user = userEvent.setup({ delay: null })
    const rows: Upstream[] = [openPlatform()]
    let listCalls = 0
    const client = clientWith(rows, {
      ListUpstreams: () => {
        listCalls += 1
        return create(ListUpstreamsResponseSchema, { upstreams: [...rows] })
      },
      DeletePlatform: () => {
        rows.length = 0
        return create(DeletePlatformResponseSchema, {})
      },
    })

    renderWithClient({ client, children: <UpstreamsPage /> })

    await screen.findByText('我的中转站')
    const del = within(rowOf('我的中转站')).getByRole('button', { name: '删除' })
    await waitFor(() => expect(del).toBeEnabled())
    await user.click(del)
    const confirm = await screen.findByRole('alertdialog')
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(listCalls).toBe(2)
    })
    await waitFor(() => {
      expect(screen.queryByText('我的中转站')).not.toBeInTheDocument()
    })
  })
})

describe('useUpdatePlatform：请求 init 里 kind 的 presence', () => {
  function setup() {
    const sent: Record<string, unknown>[] = []
    const client = clientWith([], {
      UpdatePlatform: (input) => {
        sent.push({ ...(input as unknown as Record<string, unknown>) })
        return create(UpdatePlatformResponseSchema, {})
      },
    })
    const queryClient = makeTestQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <AdminClientProvider client={client}>{children}</AdminClientProvider>
      </QueryClientProvider>
    )
    return { sent, wrapper }
  }

  it('提供了非空 kind：请求 init 带 kind', async () => {
    const { sent, wrapper } = setup()
    const { result } = renderHook(() => useUpdatePlatform(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({
        primaryId: 7n,
        label: '我的中转站',
        kind: 'anthropic',
      })
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveProperty('kind', 'anthropic')
  })

  it('kind 是 undefined 或空串：请求 init 不出现 kind', async () => {
    const { sent, wrapper } = setup()
    const { result } = renderHook(() => useUpdatePlatform(), { wrapper })

    await act(async () => {
      await result.current.mutateAsync({ primaryId: 7n, label: '没带 kind' })
    })
    await act(async () => {
      await result.current.mutateAsync({
        primaryId: 7n,
        label: '空串 kind',
        kind: '',
      })
    })
    await act(async () => {
      await result.current.mutateAsync({
        primaryId: 7n,
        label: '空白 kind',
        kind: '   ',
      })
    })

    expect(sent).toHaveLength(3)
    for (const request of sent) {
      expect(request).not.toHaveProperty('kind')
    }
  })
})
