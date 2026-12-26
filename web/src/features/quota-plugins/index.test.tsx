import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  BenefitStatusSchema,
  CheckinState,
  ConfigItemSchema,
  GetBenefitStatusResponseSchema,
  InstallPluginFromGitResponseSchema,
  ListConfigResponseSchema,
  ListPluginsResponseSchema,
  ListUpstreamsResponseSchema,
  PluginCapability,
  PluginPlatformSchema,
  PluginSchema,
  PluginState,
  RunBenefitNowResponseSchema,
  SetConfigResponseSchema,
  SetPluginCheckinEnabledResponseSchema,
  SetPluginStateResponseSchema,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { ConfigItem, Plugin, Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { QuotaPluginsPage } from '@/features/quota-plugins/index'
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

function plugin(options: {
  id: string
  label: string
  state?: PluginState
  platformId?: string
  capabilities?: PluginCapability[]
  checkinEnabled?: boolean
  builtin?: boolean
}): Plugin {
  return create(PluginSchema, {
    id: options.id,
    label: options.label,
    state: options.state ?? PluginState.ACTIVE,
    capabilities: options.capabilities ?? [PluginCapability.FORWARD],
    platforms: options.platformId
      ? [
          create(PluginPlatformSchema, {
            platformId: options.platformId,
            label: options.platformId,
            baseUrl: 'https://example.com/v1',
          }),
        ]
      : [],
    fields: [],
    checkinEnabled: options.checkinEnabled ?? false,
    builtin: options.builtin ?? false,
  })
}

function platform(id: string, accountCount = 0, pluginId = ''): Upstream {
  return create(UpstreamSchema, {
    id,
    kind: 'openai',
    label: id,
    baseUrl: 'https://example.com/v1',
    state: UpstreamState.READY,
    pluginIds: pluginId ? [pluginId] : [],
    accountCount,
    accounts: Array.from({ length: accountCount }, (_, index) =>
      create(AccountSchema, {
        id: `${id}-acc-${index + 1}`,
        platform: id,
        alias: '',
        enabled: true,
        status: 'usable',
        credentialCount: 1,
      })
    ),
  })
}

function configItem(
  key: string,
  label: string,
  pluginId: string,
  extra: Partial<{ value: string; source: string }> = {}
): ConfigItem {
  return create(ConfigItemSchema, {
    key,
    group: pluginId ? '' : 'general',
    label,
    value: extra.value ?? '1000',
    source: extra.source ?? 'default',
    fallback: '1000',
    description: '',
    secret: false,
    hasValue: true,
    pluginId,
  })
}

type Options = {
  plugins: Plugin[]
  upstreams?: Upstream[]
  items?: ConfigItem[]
  pendingRestart?: boolean
  benefits?: ReturnType<typeof benefit>[]
  onSetConfig?: (input: { key?: string; value?: string }) => void
  onSetPluginState?: (input: { pluginId?: string; state?: PluginState }) => void
  onSetCheckin?: (input: { pluginId?: string; enabled?: boolean }) => void
  beforeSetCheckin?: (input: { pluginId?: string; enabled?: boolean }) => void
  onInstallFromGit?: (input: { url?: string }) => void
  installOk?: boolean
  installMessage?: string
  downloadedPlugin?: Plugin
}

function benefit(
  overrides: Partial<{
    upstreamId: string
    accountId: string
    summary: string
    checkinState: CheckinState
  }> = {}
) {
  return create(BenefitStatusSchema, {
    upstreamId: 'checkin-platform',
    accountId: 'checkin-platform-acc-1',
    summary: '今日已签到',
    checkinState: CheckinState.SIGNED,
    ...overrides,
  })
}

function clientOf(options: Options) {
  let pluginListCalls = 0
  let checkinValue = false
  let downloaded = false
  const client = mockAdminClient({
    ListPlugins: () => {
      pluginListCalls += 1
      return create(ListPluginsResponseSchema, {
        plugins: [
          ...(downloaded && options.downloadedPlugin
            ? [options.downloadedPlugin]
            : []),
          ...options.plugins.map((entry) =>
          entry.capabilities.includes(PluginCapability.BENEFITS)
            ? create(PluginSchema, {
                ...entry,
                checkinEnabled:
                  checkinValue || entry.checkinEnabled,
              })
            : entry
          ),
        ],
      })
    },
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, { upstreams: options.upstreams ?? [] }),
    ListConfig: () =>
      create(ListConfigResponseSchema, {
        items: options.items ?? [],
        pendingRestart: options.pendingRestart ?? false,
      }),
    SetConfig: (input) => {
      options.onSetConfig?.(input)
      return create(SetConfigResponseSchema, { ok: true, message: '已保存' })
    },
    SetPluginState: (input) => {
      options.onSetPluginState?.(input)
      return create(SetPluginStateResponseSchema, { ok: true })
    },
    InstallPluginFromGit: (input) => {
      options.onInstallFromGit?.(input)
      const ok = options.installOk ?? true
      if (ok) downloaded = true
      return create(InstallPluginFromGitResponseSchema, {
        ok,
        message: options.installMessage ?? (ok ? '下载完成' : '下载失败'),
        plugin: ok ? options.downloadedPlugin : undefined,
      })
    },
    GetBenefitStatus: () =>
      create(GetBenefitStatusResponseSchema, {
        benefits: options.benefits ?? [],
      }),
    RunBenefitNow: () =>
      create(RunBenefitNowResponseSchema, { ok: true, lines: ['签到完成'] }),
    SetPluginCheckinEnabled: (input) => {
      options.onSetCheckin?.(input)
      options.beforeSetCheckin?.(input)
      checkinValue = Boolean(input.enabled)
      return create(SetPluginCheckinEnabledResponseSchema, {
        ok: true,
        message: '已保存',
        plugin: create(PluginSchema, {
          id: input.pluginId,
          checkinEnabled: checkinValue,
        }),
      })
    },
  })
  return { client, pluginListCalls: () => pluginListCalls }
}

describe('插件列表页', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('一行一个插件：名字摆出来，每行一个开关，没有签到页的入口', async () => {
    const { client } = clientOf({
      plugins: [
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
        plugin({ id: 'wallet', label: 'TokenRhythm 钱包', state: PluginState.OFF }),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const list = await screen.findByRole('list', { name: '插件列表' })
    expect(
      within(list).getByRole('listitem', { name: '插件 七牛云资源包' })
    ).toBeInTheDocument()
    expect(within(list).getAllByRole('switch')).toHaveLength(2)
    expect(
      within(list).getByRole('switch', { name: '七牛云资源包 的开关' })
    ).toBeChecked()
    expect(
      within(list).getByRole('switch', { name: 'TokenRhythm 钱包 的开关' })
    ).not.toBeChecked()
    expect(screen.queryByText('签到')).toBeNull()
  })

  it('启用的插件匹配到有账号的平台时名字右边标「已生效」', async () => {
    const { client } = clientOf({
      plugins: [
        plugin({ id: 'qiniu', label: '七牛云资源包', platformId: 'my-qiniu' }),
        plugin({ id: 'lonely', label: '没账号的插件', platformId: 'no-account' }),
        plugin({
          id: 'off',
          label: '停用的插件',
          state: PluginState.OFF,
          platformId: 'off-platform',
          capabilities: [PluginCapability.QUOTA],
        }),
      ],
      upstreams: [
        platform('my-qiniu', 1, 'qiniu'),
        platform('no-account', 0, 'lonely'),
        platform('off-platform', 1, 'off'),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const activeRow = await screen.findByRole('listitem', {
      name: '插件 七牛云资源包',
    })
    expect(within(activeRow).getByText('已生效')).toBeInTheDocument()
    expect(
      within(screen.getByRole('listitem', { name: '插件 没账号的插件' })).queryByText('已生效')
    ).toBeNull()
    expect(
      within(screen.getByRole('listitem', { name: '插件 停用的插件' })).queryByText('已生效')
    ).toBeNull()
  })

  it('插件开关仍然直接改 state', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { pluginId?: string; state?: PluginState }[] = []
    const { client } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      onSetPluginState: (input) => sent.push(input),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const toggle = await screen.findByRole('switch', {
      name: '七牛云资源包 的开关',
    })
    await user.click(toggle)

    await waitFor(() => {
      expect(sent).toEqual([
        expect.objectContaining({
          pluginId: 'qiniu',
          state: PluginState.OFF,
        }),
      ])
    })
  })

  it('齿轮点开弹框：显示这个插件的设置项，固定设置项不混进来，保存走 SetConfig', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { key?: string; value?: string }[] = []
    const { client } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      items: [
        configItem('QINIU_INTERVAL_MS', '刷新间隔', 'qiniu', { value: '30000' }),
        configItem('REQUIRE_API_KEY', '是否开启 API KEY 验证', ''),
      ],
      pendingRestart: true,
      onSetConfig: (input) => sent.push({ key: input.key, value: input.value }),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const row = await screen.findByRole('listitem', { name: '插件 七牛云资源包' })
    // 设置不再摆在行里，行里也没有展开触发器。
    expect(within(row).queryByText('刷新间隔')).toBeNull()
    expect(
      within(row).queryByRole('button', { name: '展开 七牛云资源包 的签到' })
    ).toBeNull()

    await user.click(
      within(row).getByRole('button', { name: '编辑' })
    )

    const dialog = await screen.findByRole('dialog', {
      name: '编辑 七牛云资源包',
    })
    expect(within(dialog).getByText('刷新间隔')).toBeInTheDocument()
    expect(within(dialog).queryByText('是否开启 API KEY 验证')).toBeNull()

    await user.click(within(dialog).getByRole('button', { name: '改' }))
    // 待重启提示照服务端那份 pendingRestart 说。
    expect(screen.getByText('写入数据库后，重启才生效。')).toBeInTheDocument()
    const input = screen.getByLabelText('新值')
    await user.clear(input)
    await user.type(input, '60000')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(sent).toEqual([{ key: 'QINIU_INTERVAL_MS', value: '60000' }])
    })
  })

  it('没有设置项的非 benefits 插件不摆齿轮', async () => {
    const { client } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      items: [configItem('REQUIRE_API_KEY', '是否开启 API KEY 验证', '')],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const row = await screen.findByRole('listitem', { name: '插件 七牛云资源包' })
    expect(
      within(row).queryByRole('button', { name: '编辑' })
    ).toBeNull()
  })

  it('benefits 插件即使没有配置项也有齿轮：弹框里是签到开关', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { pluginId?: string; enabled?: boolean }[] = []
    const { client, pluginListCalls } = clientOf({
      plugins: [
        plugin({
          id: 'checkin',
          label: '签到插件',
          capabilities: [PluginCapability.BENEFITS],
          platformId: 'checkin-platform',
          checkinEnabled: false,
        }),
      ],
      upstreams: [platform('checkin-platform', 1, 'checkin')],
      benefits: [benefit()],
      onSetCheckin: (input) => sent.push(input),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const row = await screen.findByRole('listitem', { name: '插件 签到插件' })
    const gear = within(row).getByRole('button', { name: '编辑' })
    await user.click(gear)

    const dialog = await screen.findByRole('dialog', {
      name: '编辑 签到插件',
    })
    const checkinSwitch = within(dialog).getByRole('switch', {
      name: '签到插件 的签到开关',
    })
    expect(checkinSwitch).not.toBeChecked()

    await user.click(checkinSwitch)

    await waitFor(() => {
      expect(sent).toEqual([expect.objectContaining({ pluginId: 'checkin', enabled: true })])
    })
    // 改完插件那一行要重取（checkinEnabled 变了）。
    await waitFor(() => {
      expect(pluginListCalls()).toBeGreaterThan(1)
    })
    await waitFor(() => {
      expect(
        within(dialog).getByRole('switch', { name: '签到插件 的签到开关' })
      ).toBeChecked()
    })
  })

  it('benefits 插件展开显示这个插件名下平台的签到详情，别的平台不出现', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = clientOf({
      plugins: [
        plugin({
          id: 'checkin',
          label: '签到插件',
          capabilities: [PluginCapability.BENEFITS],
          platformId: 'checkin-platform',
        }),
      ],
      upstreams: [
        platform('checkin-platform', 1, 'checkin'),
        platform('other-platform', 1, 'other'),
      ],
      benefits: [
        benefit(),
        benefit({
          upstreamId: 'other-platform',
          accountId: 'other-platform-acc-1',
          summary: '别的平台也签了',
        }),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const row = await screen.findByRole('listitem', { name: '插件 签到插件' })
    const expand = within(row).getByRole('button', {
      name: '展开 签到插件 的签到',
    })
    expect(expand).toHaveAttribute('aria-expanded', 'false')

    await user.click(expand)

    const region = screen.getByRole('region', { name: '插件 签到插件' })
    // 本插件的平台行在：状态、账号名与「立即签到」路径都在这一块里。
    expect(
      await within(region).findByRole('listitem', {
        name: 'checkin-platform 签到行',
      })
    ).toBeInTheDocument()
    expect(within(region).getByText('今日已签到')).toBeInTheDocument()
    expect(
      within(region).getByRole('button', { name: '立即签到' })
    ).toBeInTheDocument()
    // 不归这个插件的平台不出现。
    expect(
      within(region).queryByRole('listitem', { name: 'other-platform 签到行' })
    ).toBeNull()

    await user.click(
      within(region).getByRole('button', { name: 'checkin-platform 签到' })
    )
    expect(
      within(region).getByText('未命名账号')
    ).toBeInTheDocument()
  })

  it('非 benefits 插件没有展开触发器', async () => {
    const { client } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const row = await screen.findByRole('listitem', { name: '插件 七牛云资源包' })
    expect(
      within(row).queryByRole('button', { name: /的签到$/ })
    ).toBeNull()
    expect(within(row).queryByRole('region')).toBeNull()
  })

  it('不能展开的行在箭头位置放等宽占位，标题与可展开行对齐', async () => {
    const { client } = clientOf({
      plugins: [
        plugin({
          id: 'checkin',
          label: '签到插件',
          capabilities: [PluginCapability.BENEFITS],
        }),
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
      ],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const expandable = await screen.findByRole('listitem', {
      name: '插件 签到插件',
    })
    const flat = screen.getByRole('listitem', { name: '插件 七牛云资源包' })
    // 可展开行的箭头与不可展开行的占位同宽（size-4）。
    const chevron = within(expandable)
      .getByRole('button', { name: /的签到$/ })
      .querySelector('svg')
    expect(chevron?.getAttribute('class')).toContain('size-4')
    const placeholder = flat.querySelector(
      '[data-slot="expand-chevron-placeholder"]'
    )
    if (!placeholder) throw new Error('找不到箭头占位')
    expect(placeholder.getAttribute('class')).toContain('size-4')
    expect(placeholder.getAttribute('class')).toContain('shrink-0')
    // 占位在标题前面。
    const title = within(flat).getByText('七牛云资源包')
    expect(
      Boolean(
        placeholder.compareDocumentPosition(title) &
          Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true)
  })

  it('内置插件行显示内置徽章，开关禁用不可点，设置入口仍可用', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { pluginId?: string; state?: PluginState }[] = []
    const { client } = clientOf({
      plugins: [
        plugin({ id: 'minimax', label: 'MiniMax Code', builtin: true }),
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
      ],
      items: [
        configItem('MINIMAX_API_KEY', 'MiniMax Key', 'minimax', {
          value: 'sk-TESTONLY0000000000', // privacy:allow — 编造的样例
        }),
      ],
      onSetPluginState: (input) => sent.push(input),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const builtinRow = await screen.findByRole('listitem', {
      name: '插件 MiniMax Code',
    })
    expect(within(builtinRow).getByText('内置')).toBeInTheDocument()
    const builtinSwitch = within(builtinRow).getByRole('switch', {
      name: 'MiniMax Code 的开关',
    })
    expect(builtinSwitch).toBeDisabled()
    expect(builtinSwitch).toHaveAttribute('title', '内置插件不可关闭')
    await user.click(builtinSwitch)
    expect(sent).toEqual([])

    const normalRow = screen.getByRole('listitem', {
      name: '插件 七牛云资源包',
    })
    expect(within(normalRow).queryByText('内置')).toBeNull()
    expect(
      within(normalRow).getByRole('switch', { name: '七牛云资源包 的开关' })
    ).toBeEnabled()

    await user.click(
      within(builtinRow).getByRole('button', { name: '编辑' })
    )
    const dialog = await screen.findByRole('dialog', {
      name: '编辑 MiniMax Code',
    })
    expect(within(dialog).getByText('MiniMax Key')).toBeInTheDocument()
  })

  it('服务端仍返回 web-tools 伪插件时也不在插件列表里显示', async () => {
    const { client } = clientOf({
      plugins: [
        plugin({ id: 'web-tools', label: 'Web 工具', builtin: true }),
        plugin({ id: 'qiniu', label: '七牛云资源包' }),
      ],
      items: [],
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    expect(await screen.findByText('七牛云资源包')).toBeInTheDocument()
    expect(screen.queryByText('Web 工具')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('listitem', { name: '插件 Web 工具' })
    ).not.toBeInTheDocument()
  })
  it('顶部平铺 GitHub 输入框与下载按钮：提交后清空、刷新列表、新插件为 off，不误触发开关', async () => {
    const user = userEvent.setup({ delay: null })
    const sent: { url?: string }[] = []
    const stateSent: unknown[] = []
    const { client, pluginListCalls } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      downloadedPlugin: plugin({
        id: 'new-plugin',
        label: '新插件',
        state: PluginState.OFF,
      }),
      onInstallFromGit: (input) => sent.push(input),
      onSetPluginState: (input) => stateSent.push(input),
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const input = await screen.findByLabelText('GitHub 插件下载地址')
    expect(input).toHaveAttribute(
      'placeholder',
      expect.stringContaining('https://github.com/<user>/<repo>')
    )
    expect(input.getAttribute('placeholder')).toContain(
      'tree/main/packages/<plugin_id>'
    )
    const downloadButtons = screen.getAllByRole('button', { name: '下载' })
    expect(downloadButtons).toHaveLength(1)
    expect(downloadButtons[0]).toBeDisabled()
    expect(screen.queryByRole('dialog')).toBeNull()

    const callsBefore = pluginListCalls()
    await user.type(input, '  https://github.com/example/new-plugin  ')
    await user.click(downloadButtons[0])

    await waitFor(() => {
      expect(sent).toEqual([
        expect.objectContaining({
          url: 'https://github.com/example/new-plugin',
        }),
      ])
    })
    await waitFor(() => {
      expect(input).toHaveValue('')
    })
    expect(await screen.findByText('下载完成')).toBeInTheDocument()
    expect(pluginListCalls()).toBeGreaterThan(callsBefore)

    const row = await screen.findByRole('listitem', {
      name: '插件 新插件',
    })
    expect(
      within(row).getByRole('switch', { name: '新插件 的开关' })
    ).not.toBeChecked()
    expect(stateSent).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('下载失败时在输入框下方显示服务端 message 且不清空输入', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = clientOf({
      plugins: [plugin({ id: 'qiniu', label: '七牛云资源包' })],
      installOk: false,
      installMessage: '仓库里没有插件清单',
    })

    renderWithClient({ client, children: <QuotaPluginsPage /> })

    const input = await screen.findByLabelText('GitHub 插件下载地址')
    await user.type(input, 'github/example/missing')
    await user.click(screen.getByRole('button', { name: '下载' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '仓库里没有插件清单'
    )
    expect(input).toHaveValue('github/example/missing')
    expect(screen.queryByText('下载完成')).toBeNull()
  })
})
