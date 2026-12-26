import { create } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AccountSchema,
  InvokePluginActionResponseSchema,
  ListAccountsResponseSchema,
  ListConfigResponseSchema,
  ListCredentialsResponseSchema,
  ListPluginsResponseSchema,
  ListUpstreamsResponseSchema,
  PluginCapability,
  PluginPlatformSchema,
  PluginSchema,
  PluginState,
  ProviderPolicy,
  UpstreamSchema,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { QuotaPluginsPage } from '@/features/quota-plugins/index'
import { UpstreamsPage } from '@/features/upstreams/index'
import { ZcodeClaimPanel } from '@/features/quota-plugins/zcode-claim/zcode-claim-panel'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'
import type { TracelessResult } from '@/features/quota-plugins/zcode-claim/aliyun-captcha'

const { runTraceless } = vi.hoisted(() => ({
  runTraceless: vi.fn<() => Promise<TracelessResult>>(),
}))

vi.mock('@/features/quota-plugins/zcode-claim/aliyun-captcha', () => ({
  runTracelessVerification: (...args: unknown[]) => runTraceless(...(args as [])),
}))

function verification(param: string): TracelessResult {
  return { ok: true, param, interactive: false }
}

function account(id: string, alias: string) {
  return create(AccountSchema, {
    id,
    platform: 'zcode',
    alias,
    enabled: true,
    status: 'usable',
    credentialCount: 1,
  })
}

function statusOutput(options: {
  title?: string
  planId?: string
  campaignId?: string
  captchaProvider?: string
} = {}): string {
  return JSON.stringify({
    ok: true,
    message: '',
    claimable: true,
    offers: [
      {
        id: 'camp-1/plan-1',
        title: options.title ?? '周积分包',
        priority: 10,
        claimed: false,
        offer: {
          planId: options.planId ?? 'plan-1',
          campaignId: options.campaignId ?? 'camp-1',
        },
      },
    ],
    captcha: {
      provider: options.captchaProvider ?? 'aliyun-traceless',
      params: {
        scriptUrl: 'https://example.com/AliyunCaptcha.js',
        sceneId: 'scene-TESTONLY',
        prefix: 'prefix-TESTONLY',
        region: 'cn',
        language: 'cn',
      },
    },
  })
}

const claimedOutput = JSON.stringify({
  ok: true,
  outcome: 'claimed',
  message: '领到了',
  title: '周积分包',
  effectiveAtMs: new Date(2026, 0, 2, 13, 0).getTime(),
  upstreamMessage: '',
})

type InvokeRecord = {
  pluginId?: string
  accountId?: string
  action?: string
  input?: Record<string, unknown>
}

function setup(options: {
  statusByAccount?: Record<string, string>
  manualOutput?: string
} = {}) {
  const invokes: InvokeRecord[] = []
  const client = mockAdminClient({
    InvokePluginAction: (input) => {
      const record = input as unknown as {
        pluginId?: string
        accountId?: string
        action?: string
        inputJson?: string
      }
      let parsedInput: Record<string, unknown> = {}
      try {
        parsedInput = JSON.parse(record.inputJson ?? '{}') as Record<string, unknown>
      } catch {
        parsedInput = {}
      }
      invokes.push({
        pluginId: record.pluginId,
        accountId: record.accountId,
        action: record.action,
        input: parsedInput,
      })
      const outputJson =
        record.action === 'claimManual'
          ? (options.manualOutput ?? claimedOutput)
          : (options.statusByAccount?.[record.accountId ?? ''] ?? statusOutput())
      return create(InvokePluginActionResponseSchema, { outputJson })
    },
  })
  return { client, invokes }
}

describe('ZCode 领取面板（插件页专属）', () => {
  beforeEach(() => {
    runTraceless.mockReset()
    runTraceless.mockResolvedValue(verification('param-TESTONLY'))
  })

  it('多账号各一份状态：点第二个账号的领取只动第二个账号', async () => {
    const user = userEvent.setup({ delay: null })
    const { client, invokes } = setup({
      statusByAccount: {
        'acc-a': statusOutput({ title: '甲的活动', planId: 'plan-A' }),
        'acc-b': statusOutput({ title: '乙的活动', planId: 'plan-B' }),
      },
    })
    renderWithClient({
      client,
      children: (
        <ZcodeClaimPanel
          active
          accounts={[account('acc-a', '账号甲'), account('acc-b', '账号乙')]}
        />
      ),
    })
    expect(await screen.findByText('甲的活动')).toBeInTheDocument()
    expect(await screen.findByText('乙的活动')).toBeInTheDocument()
    const buttons = await screen.findAllByRole('button', { name: '领取额度' })
    expect(buttons).toHaveLength(2)
    await user.click(buttons[1])

    await waitFor(() => expect(invokes.some((i) => i.action === 'claimManual')).toBe(true))
    const manual = invokes.find((i) => i.action === 'claimManual')
    expect(manual?.pluginId).toBe('zcode')
    expect(manual?.accountId).toBe('acc-b')
    expect(manual?.input?.offer).toEqual({ planId: 'plan-B', campaignId: 'camp-1' })
    expect(manual?.input?.challenge).toEqual({
      provider: 'aliyun-traceless',
      token: 'param-TESTONLY',
      region: 'cn',
    })
    // 验证码配置来自 claimStatus 的回包，脚本地址不写死在面板里。
    expect(runTraceless).toHaveBeenCalledTimes(1)
    const config = (runTraceless.mock.calls[0] as unknown as [{ scriptUrl: string }])[0]
    expect(config.scriptUrl).toContain('example.com')
    expect(await screen.findByText(/已领到/)).toBeInTheDocument()
  })

  it('多账号同页时验证码容器与按钮的 DOM id 互不相同', async () => {
    const { client } = setup()
    const { container } = renderWithClient({
      client,
      children: (
        <ZcodeClaimPanel
          active
          accounts={[account('acc-a', '账号甲'), account('acc-b', '账号乙')]}
        />
      ),
    })
    await screen.findAllByRole('button', { name: '领取额度' })
    const ids = Array.from(
      container.querySelectorAll('[id^="zcode-claim-"]')
    ).map((node) => node.id)
    expect(ids.length).toBeGreaterThanOrEqual(4)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('领取状态回包不合法时如实说响应不合法，不冒充没有可领的', async () => {
    const { client } = setup({
      statusByAccount: { 'acc-a': 'this is not json' },
    })
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    expect(await screen.findByText('领取响应不合法')).toBeInTheDocument()
    expect(screen.queryByText('此刻没有可领的')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '领取额度' })).not.toBeInTheDocument()
  })

  it('手动领取回包不合法时说响应不合法，不冒充任何结论', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = setup({ manualOutput: '{"outcome":42}' })
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    await user.click(await screen.findByRole('button', { name: '领取额度' }))
    expect(await screen.findByText('领取响应不合法')).toBeInTheDocument()
    expect(screen.queryByText(/已领到/)).not.toBeInTheDocument()
  })

  it('不认识的 outcome 落结论未知', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = setup({
      manualOutput: JSON.stringify({
        ok: false,
        outcome: 'brand_new_outcome',
        message: '插件原话',
        title: '',
        effectiveAtMs: null,
        upstreamMessage: '',
      }),
    })
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    await user.click(await screen.findByRole('button', { name: '领取额度' }))
    expect(await screen.findByText(/还不知道/)).toBeInTheDocument()
    expect(screen.queryByText(/已领到/)).not.toBeInTheDocument()
  })

  it('验证码没过时不发领取请求', async () => {
    const user = userEvent.setup({ delay: null })
    runTraceless.mockResolvedValue({
      ok: false,
      stage: 'verification',
      code: 'DYNAMICJS_FAIL',
      message: '',
    })
    const { client, invokes } = setup()
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    await user.click(await screen.findByRole('button', { name: '领取额度' }))
    expect(await screen.findByText(/没能通过验证码/)).toBeInTheDocument()
    expect(invokes.some((i) => i.action === 'claimManual')).toBe(false)
  })

  it('验证码配置不全时按钮不可点并说明', async () => {
    const { client } = setup({
      statusByAccount: { 'acc-a': statusOutput({ captchaProvider: '' }) },
    })
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    const button = await screen.findByRole('button', { name: '领取额度' })
    expect(button).toBeDisabled()
    expect(screen.getByText(/验证码配置不全/)).toBeInTheDocument()
  })

  it('插件停用给空态；没有匹配账号也给空态', async () => {
    const { client } = setup()
    const off = renderWithClient({
      client,
      children: (
        <ZcodeClaimPanel active={false} accounts={[account('acc-a', '账号甲')]} />
      ),
    })
    expect(screen.getByText(/插件已停用/)).toBeInTheDocument()
    off.unmount()
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[]} />,
    })
    expect(await screen.findByText('没有匹配的 ZCode 账号')).toBeInTheDocument()
  })

  it('领取成功显示活动名与生效时刻', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = setup()
    renderWithClient({
      client,
      children: <ZcodeClaimPanel active accounts={[account('acc-a', '账号甲')]} />,
    })
    await user.click(await screen.findByRole('button', { name: '领取额度' }))
    const text = await screen.findByText(/已领到/)
    expect(text).toHaveTextContent('周积分包')
    expect(text).toHaveTextContent('13:00 生效')
  })
})

function zcodePluginPageSetup(state: PluginState) {
  const invokes: InvokeRecord[] = []
  const withPage = mockAdminClient({
    ListPlugins: () =>
      create(ListPluginsResponseSchema, {
        plugins: [
          create(PluginSchema, {
            id: 'zcode',
            label: 'ZCode',
            state,
            capabilities: [PluginCapability.ACTIONS],
            platforms: [
              create(PluginPlatformSchema, {
                platformId: 'zcode',
                label: 'ZCode',
                baseUrl: 'https://example.com',
              }),
            ],
          }),
        ],
      }),
    ListUpstreams: () =>
      create(ListUpstreamsResponseSchema, {
        upstreams: [
          create(UpstreamSchema, {
            id: 'zcode',
            kind: 'zcode',
            label: 'ZCode',
            state: UpstreamState.READY,
            policy: ProviderPolicy.SINGLE,
            policies: [ProviderPolicy.SINGLE],
            pluginIds: ['zcode'],
            accountCount: 1,
            hasEnabledAccount: true,
            accounts: [account('acc-a', '领取账号')],
          }),
        ],
      }),
    ListConfig: () =>
      create(ListConfigResponseSchema, { items: [], pendingRestart: false }),
    ListAccounts: () => create(ListAccountsResponseSchema, { accounts: [] }),
    ListCredentials: () =>
      create(ListCredentialsResponseSchema, { credentials: [] }),
    InvokePluginAction: (input) => {
      const record = input as unknown as { action?: string; accountId?: string }
      invokes.push({ action: record.action, accountId: record.accountId })
      return create(InvokePluginActionResponseSchema, {
        outputJson: statusOutput(),
      })
    },
  })
  return { client: withPage, invokes }
}

describe('领取面板挂载点', () => {
  beforeEach(() => {
    runTraceless.mockReset()
    runTraceless.mockResolvedValue(verification('param-TESTONLY'))
  })

  it('插件列表页的 ZCode 行下面有领取面板', async () => {
    const { client } = zcodePluginPageSetup(PluginState.ACTIVE)
    renderWithClient({ client, children: <QuotaPluginsPage /> })
    expect(await screen.findByText('活动额度领取')).toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: '领取额度' })
    ).toBeInTheDocument()
  })

  it('插件停用时 ZCode 行下面是停用空态', async () => {
    const { client } = zcodePluginPageSetup(PluginState.OFF)
    renderWithClient({ client, children: <QuotaPluginsPage /> })
    expect(await screen.findByText(/插件已停用/)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '领取额度' })
    ).not.toBeInTheDocument()
  })

  it('平台页账号行上没有领取按钮（领取只在插件页）', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = zcodePluginPageSetup(PluginState.ACTIVE)
    renderWithClient({ client, children: <UpstreamsPage /> })
    await user.click(
      await screen.findByRole('button', { name: '展开 zcode 的账号与凭据' })
    )
    expect(await screen.findByText('领取账号')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: '领取额度' })
    ).not.toBeInTheDocument()
  })
})
