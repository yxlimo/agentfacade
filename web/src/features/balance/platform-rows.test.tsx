import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  BalanceSummarySchema,
  GetBalanceResponseSchema,
  ListPluginsResponseSchema,
  ListUpstreamsResponseSchema,
  PluginCapability,
  PluginSchema,
  PluginState,
  TokenPlanSchema,
  TokenPlanWindowSchema,
  UpstreamQuotaSchema,
  UpstreamSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { BalancePage } from '@/features/balance/index'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

/** 平台清单里的一行。额度页的行集合来自它。 */
function platform(
  id: string,
  label = '',
  overrides: Partial<MessageInitShape<typeof UpstreamSchema>> = {},
) {
  const base: MessageInitShape<typeof UpstreamSchema> = {
    id,
    label,
    quotaPluginId: 'quota',
  }
  return create(UpstreamSchema, Object.assign(base, overrides))
}

/** 一份平台清单：`ListUpstreams` 的答复。 */
function platformList(upstreams: ReturnType<typeof platform>[]) {
  return create(ListUpstreamsResponseSchema, { upstreams })
}

/** 一条积分额度。总额大于 0：0 是「平台没报总额」，不是「额度是 0」。 */
function balanceQuota(
  upstreamId: string,
  accountId: string,
  remaining: number,
  accountName = '',
) {
  return create(UpstreamQuotaSchema, {
    upstreamId,
    accountId,
    accountName,
    balance: create(BalanceSummarySchema, {
      available: remaining,
      unit: 'credits',
      total: remaining + 800,
      used: 800,
    }),
  })
}

/**
 * 一个平台一行，摘要与各账号明细直接平铺。
 */
describe('一个平台一行', () => {
  it('同一平台的两个账号收在一行里，默认折叠，点开才看明细', async () => {
    const user = userEvent.setup({ delay: null })
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('tokenrhythm', '', {
            accountCount: 2,
            quota: balanceQuota('tokenrhythm', 'tenant-1', 1200, '租户一'),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            balanceQuota('tokenrhythm', 'tenant-1', 1200, '租户一'),
            balanceQuota('tokenrhythm', 'tenant-2', 800, '租户二'),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'tokenrhythm 额度行',
    })
    expect(within(row).getByText('2 个账号')).toBeInTheDocument()
    expect(
      within(row).queryByRole('region', { name: 'tokenrhythm 额度明细' })
    ).toBeNull()
    const toggle = within(row).getByRole('button', {
      name: '展开 tokenrhythm 的额度明细',
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', 'quota-detail-tokenrhythm')
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const detail = within(row).getByRole('region', {
      name: 'tokenrhythm 额度明细',
    })
    expect(detail).toHaveAttribute('id', 'quota-detail-tokenrhythm')
    expect(within(detail).getByText('账号 租户一')).toBeInTheDocument()
    expect(within(detail).getByText('账号 租户二')).toBeInTheDocument()
  })
  it('默认折叠，点展开看明细，再点收起', async () => {
    const user = userEvent.setup({ delay: null })
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('qoder-cn', '', {
            accountCount: 1,
            quota: balanceQuota('qoder-cn', 'acc-1', 1200),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('qoder-cn', 'acc-1', 1200)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'qoder-cn 额度行' })
    expect(
      within(row).queryByRole('region', { name: 'qoder-cn 额度明细' })
    ).toBeNull()
    // 折叠时摘要仍然可见。
    expect(within(row).getAllByText('1,200 点').length).toBeGreaterThan(0)
    const toggle = within(row).getByRole('button', {
      name: '展开 qoder-cn 的额度明细',
    })
    expect(toggle).toHaveAttribute('aria-controls', 'quota-detail-qoder-cn')
    await user.click(toggle)
    const detail = within(row).getByRole('region', { name: 'qoder-cn 额度明细' })
    expect(detail).toHaveAttribute('id', 'quota-detail-qoder-cn')
    expect(within(detail).getByText('1,200 点')).toBeInTheDocument()
    const collapse = within(row).getByRole('button', {
      name: '收起 qoder-cn 的额度明细',
    })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    await user.click(collapse)
    expect(
      within(row).queryByRole('region', { name: 'qoder-cn 额度明细' })
    ).toBeNull()
  })
  it('折叠摘要直接用平台清单里缓存的套餐额度', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('minimax', '', {
            accountCount: 2,
            quota: create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-plan',
              tokenPlan: create(TokenPlanSchema, {
                windows: [
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'interval',
                    remainingPercent: 72,
                    resetsAt: 0n,
                  }),
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'weekly',
                    remainingPercent: 15,
                    resetsAt: 0n,
                  }),
                ],
              }),
            }),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            // 一个只有余额的账号排在前，摘要仍应挑有套餐额度的那个。
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-money',
              balance: create(BalanceSummarySchema, {
                available: 8,
                unit: 'CNY',
              }),
            }),
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-plan',
              tokenPlan: create(TokenPlanSchema, {
                windows: [
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'interval',
                    remainingPercent: 72,
                    resetsAt: 0n,
                  }),
                  create(TokenPlanWindowSchema, {
                    label: 'general',
                    kind: 'weekly',
                    remainingPercent: 15,
                    resetsAt: 0n,
                  }),
                ],
              }),
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'minimax 额度行',
    })
    expect(within(row).getAllByText(/剩 72%/).length).toBeGreaterThan(0)
    // 摘要里每个窗口都带窗口类型标签。
    expect(
      within(row).getAllByText('5 小时').length
    ).toBeGreaterThan(0)
    expect(
      within(row).getAllByText('每周').length
    ).toBeGreaterThan(0)
  })
})

/**
 * 没有额度数据的平台不展示；加载中与出错的平台仍保留位置。
 */
describe('平台清单与额度数据的可见性', () => {
  it('没有额度能力的平台不显示，哪怕答复里有别人', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('minimax'),
          platform('sense-nova', '', { quotaPluginId: '' }),
        ]),
      GetBalance: (input) =>
        create(GetBalanceResponseSchema, {
          quotas:
            (input.upstreamId ?? '') === 'minimax'
              ? [balanceQuota('minimax', 'acc-1', 100)]
              : [],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    await screen.findByRole('listitem', { name: 'minimax 额度行' })
    await waitFor(() => {
      expect(
        screen.queryByRole('listitem', { name: 'sense-nova 额度行' })
      ).toBeNull()
    })
    expect(screen.queryByText('sense-nova')).toBeNull()
  })

  it('折叠时不发请求：没有缓存摘要就写暂无额度数据', async () => {
    const asked: string[] = []
    const client = mockAdminClient({
      ListUpstreams: () => platformList([platform('minimax')]),
      GetBalance: (input) => {
        asked.push(input.upstreamId ?? '')
        return create(GetBalanceResponseSchema, { quotas: [] })
      },
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    expect(row).toHaveTextContent('暂无额度数据')
    expect(row).not.toHaveTextContent('正在读取')
    expect(asked).toEqual([])
  })

  it('标题用平台的显示名，行容器仍按 id 定位', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('minimax', 'MiniMax Code', {
            accountCount: 1,
            quota: balanceQuota('minimax', 'acc-1', 100),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('minimax', 'acc-1', 100)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', {
      name: 'minimax 额度行',
    })
    expect(within(row).getByText('MiniMax Code')).toBeInTheDocument()
  })

  it('平台没设名字：标题退回 id', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('qoder', '', {
            accountCount: 1,
            quota: balanceQuota('qoder', 'acc-1', 100),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [balanceQuota('qoder', 'acc-1', 100)],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'qoder 额度行' })
    expect(within(row).getByText('qoder')).toBeInTheDocument()
  })
})

describe('没有额度数据的平台不展示', () => {
  it('平台没有报额度：不占行，页面写明暂无额度数据', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([platform('zcode', '', { quotaPluginId: '' })]),
      GetBalance: () => create(GetBalanceResponseSchema, { quotas: [] }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(
      await screen.findByText('暂无可展示额度的平台')
    ).toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'zcode 额度行' })).toBeNull()
  })

  it('只有服务端结论没有数字：平台仍占行，写结论不写数据', async () => {
    const noQuota = create(UpstreamQuotaSchema, {
      upstreamId: 'zcode',
      accountId: 'acc-1',
      quotaState: 'no_quota',
      message: '还没有登录 ZCode，无法查询额度',
    })
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('zcode', '', {
            accountCount: 1,
            quota: create(UpstreamQuotaSchema, {
              upstreamId: 'zcode',
              accountId: 'acc-1',
              quotaState: 'no_quota',
              message: '还没有登录 ZCode，无法查询额度',
            }),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, { quotas: [noQuota] }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'zcode 额度行' })
    expect(row).toHaveTextContent('额度用尽')
    expect(screen.queryByText('暂无可展示额度的平台')).not.toBeInTheDocument()
  })

  it('平台内没有数字额度的账号不在明细里显示', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('minimax', '', {
            accountCount: 1,
            quota: balanceQuota('minimax', 'acc-money', 100, '有钱的'),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            balanceQuota('minimax', 'acc-money', 100, '有钱的'),
            create(UpstreamQuotaSchema, {
              upstreamId: 'minimax',
              accountId: 'acc-empty',
              accountName: '没数字的',
              quotaState: 'no_quota',
              message: '这里没额度',
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const row = await screen.findByRole('listitem', { name: 'minimax 额度行' })
    expect(within(row).getByText('1 个账号')).toBeInTheDocument()
    const user = userEvent.setup({ delay: null })
    await user.click(
      within(row).getByRole('button', { name: '展开 minimax 的额度明细' })
    )
    const detail = within(row).getByRole('region', { name: 'minimax 额度明细' })
    expect(within(detail).getByText('账号 有钱的')).toBeInTheDocument()
    expect(within(detail).queryByText(/没数字的/)).toBeNull()
    expect(within(detail).queryByText(/这里没额度/)).toBeNull()
    expect(within(detail).queryByText(/额度用尽/)).toBeNull()
  })
})

describe('有额度的平台全部平铺', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']

  function client() {
    return mockAdminClient({
      ListUpstreams: () =>
        platformList(
          ids.map((id, index) =>
            platform(id, '', {
              accountCount: 1,
              quota: balanceQuota(id, `${id}-acc`, 100 - index),
            }),
          ),
        ),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: ids.map((id, index) =>
            balanceQuota(id, `${id}-acc`, 100 - index),
          ),
        }),
    })
  }

  it('7 个有数据的平台全部出现，没有展开全部按钮', async () => {
    renderWithClient({ client: client(), children: <BalancePage /> })

    await screen.findByRole('listitem', { name: 'p1 额度行' })
    for (const id of ids) {
      expect(
        screen.getByRole('listitem', { name: `${id} 额度行` })
      ).toBeInTheDocument()
    }
    expect(
      screen.queryByRole('button', { name: /展开全部/ })
    ).toBeNull()
  })
})

describe('余量是 0', () => {
  it('总额是 0、余量是 0：摆出「0 点」，note 也在', async () => {
    const client = mockAdminClient({
      ListUpstreams: () =>
        platformList([
          platform('zcode', '', {
            accountCount: 1,
            quota: create(UpstreamQuotaSchema, {
              upstreamId: 'zcode',
              accountId: 'acc-1',
              balance: create(BalanceSummarySchema, {
                available: 0,
                unit: 'credits',
                total: 0,
                used: 0,
                note: '已领到「X」，23:00 生效',
              }),
              message: '火山方舟 Agent Plan 额度已取到（3 窗）。',
            }),
          }),
        ]),
      GetBalance: () =>
        create(GetBalanceResponseSchema, {
          quotas: [
            create(UpstreamQuotaSchema, {
              upstreamId: 'zcode',
              accountId: 'acc-1',
              balance: create(BalanceSummarySchema, {
                available: 0,
                unit: 'credits',
                total: 0,
                used: 0,
                note: '已领到「X」，23:00 生效',
              }),
              message: '火山方舟 Agent Plan 额度已取到（3 窗）。',
            }),
          ],
        }),
    })

    renderWithClient({ client, children: <BalancePage /> })

    const user = userEvent.setup({ delay: null })
    const row = await screen.findByRole('listitem', { name: 'zcode 额度行' })
    await waitFor(() => {
      expect(row).toHaveTextContent('0 点')
    })
    expect(
      within(row).queryByRole('region', { name: 'zcode 额度明细' })
    ).toBeNull()
    await user.click(
      within(row).getByRole('button', { name: '展开 zcode 的额度明细' })
    )
    const detail = within(row).getByRole('region', { name: 'zcode 额度明细' })
    expect(detail).toHaveTextContent('可用 0 点')
    // 两句并存不矛盾：现在可用额度就是 0，且 23:00 回来。
    expect(
      within(detail).getByText('已领到「X」，23:00 生效')
    ).toBeInTheDocument()
    // 插件自由文本不显示。
    expect(screen.queryByText(/火山方舟/)).toBeNull()
  })

  it('额度插件停用时，其平台行不出现在额度列表（含按 quotaPluginId 匹配的行）', async () => {
    const international = platform('workbuddy-intl', 'WorkBuddy 国际区', {
      quotaPluginId: 'workbuddy',
      pluginIds: [],
    })
    const plain = platform('qoder', 'Qoder')
    const client = mockAdminClient({
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'workbuddy',
              label: 'WorkBuddy',
              state: PluginState.OFF,
              capabilities: [PluginCapability.QUOTA],
            }),
          ],
        }),
      ListUpstreams: () => platformList([international, plain]),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(await screen.findByText('Qoder')).toBeInTheDocument()
    expect(screen.queryByText('WorkBuddy 国际区')).not.toBeInTheDocument()
  })

  it('同一平台在额度插件启用后出现在额度列表', async () => {
    const international = platform('workbuddy-intl', 'WorkBuddy 国际区', {
      quotaPluginId: 'workbuddy',
      pluginIds: ['workbuddy'],
      pluginRegistered: true,
    })
    const client = mockAdminClient({
      ListPlugins: () =>
        create(ListPluginsResponseSchema, {
          plugins: [
            create(PluginSchema, {
              id: 'workbuddy',
              label: 'WorkBuddy',
              state: PluginState.ACTIVE,
              capabilities: [PluginCapability.QUOTA],
            }),
          ],
        }),
      ListUpstreams: () => platformList([international]),
    })

    renderWithClient({ client, children: <BalancePage /> })

    expect(await screen.findByText('WorkBuddy 国际区')).toBeInTheDocument()
  })
})
