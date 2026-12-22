import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ConfigItemSchema,
  ListWebToolProvidersResponseSchema,
  PluginSchema,
  SetWebToolProviderOrderResponseSchema,
  SetWebToolProviderStateResponseSchema,
  WebToolProviderSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type {
  ConfigItem,
  Plugin,

} from '@/gen/agentfacade/admin/v1/admin_pb'
import { PluginSettingsButton } from '@/features/quota-plugins/plugin-settings'
import { WebSearchSourcesSection } from '@/features/quota-plugins/web-search-sources'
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

type ProviderState = {
  id: string
  label: string
  enabled: boolean
  aggregate: boolean
}

function writeFailedError(): ConnectError {
  return new ConnectError('写库失败的详情', Code.Internal, {
    'buddy-error': 'WEB_TOOL_PROVIDER_WRITE_FAILED',
  })
}

function setup(
  options: { failState?: boolean; failStateNoCode?: boolean } = {},
) {
  const state: ProviderState[] = [
    { id: 'tavily', label: 'Tavily', enabled: true, aggregate: true },
    { id: 'brave', label: 'Brave', enabled: true, aggregate: true },
    { id: 'exa', label: 'Exa', enabled: false, aggregate: false },
  ]
  const stateInputs: {
    id?: string
    enabled?: boolean
    aggregate?: boolean
  }[] = []
  const orderInputs: { ids: string[] }[] = []
  const renumber = () => {
    let order = 0
    for (const provider of state) {
      if (provider.enabled) {
        order += 1
        ;(provider as ProviderState & { order: number }).order = order
      }
    }
  }
  renumber()
  const client = mockAdminClient({
    ListWebToolProviders: () =>
      create(ListWebToolProvidersResponseSchema, {
        providers: state.map((provider) =>
          create(WebToolProviderSchema, {
            id: provider.id,
            label: provider.label,
            capabilities: ['recency'],
            enabled: provider.enabled,
            aggregate: provider.enabled && provider.aggregate,
            order: provider.enabled
              ? (provider as ProviderState & { order: number }).order
              : 0,
          })
        ),
      }),
    SetWebToolProviderState: (input) => {
      stateInputs.push({
        id: input.id,
        enabled: input.enabled,
        aggregate: input.aggregate,
      })
      if (options.failState) throw writeFailedError()
      if (options.failStateNoCode) {
        throw new ConnectError('e2e forced provider state failure', Code.FailedPrecondition)
      }
      const provider = state.find((item) => item.id === input.id)
      if (!provider) throw new Error('unknown provider')
      if (input.enabled !== undefined) {
        provider.enabled = input.enabled
        if (!input.enabled) provider.aggregate = false
        if (input.enabled) {
          state.splice(state.indexOf(provider), 1)
          state.push(provider)
        }
      }
      if (input.aggregate !== undefined) provider.aggregate = input.aggregate
      renumber()
      return create(SetWebToolProviderStateResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
    SetWebToolProviderOrder: (input) => {
      const ids = input.ids ?? []
      orderInputs.push({ ids: [...ids] })
      const enabled = state.filter((provider) => provider.enabled)
      const rest = state.filter((provider) => !provider.enabled)
      state.length = 0
      for (const id of ids) {
        const provider = enabled.find((item) => item.id === id)
        if (provider) state.push(provider)
      }
      state.push(...rest)
      renumber()
      return create(SetWebToolProviderOrderResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
  })
  return { client, state, stateInputs, orderInputs }
}


describe('Web 搜索源区域', () => {
  beforeEach(() => {
    toastSuccess.mockClear()
    toastError.mockClear()
    window.history.replaceState(null, '', '/')
  })

  it('按服务端顺序渲染：启用在前，未启用时聚合开关与上下移按实际状态禁用', async () => {
    const { client } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    expect(screen.getByText('搜索源')).toBeInTheDocument()
    const tavilyEnable = await screen.findByRole('switch', {
      name: '启用 Tavily',
    })
    expect(tavilyEnable).toBeChecked()
    expect(
      screen.getByRole('switch', { name: '参与聚合 Tavily' })
    ).toBeChecked()
    expect(
      screen.getByRole('switch', { name: '启用 Exa' })
    ).not.toBeChecked()
    expect(
      screen.getByRole('switch', { name: '参与聚合 Exa' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: '上移 Tavily' })
    ).toBeDisabled()
    expect(
      screen.getByRole('button', { name: '下移 Brave' })
    ).toBeDisabled()
    expect(screen.getByRole('button', { name: '上移 Exa' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下移 Exa' })).toBeDisabled()
  })

  it('启用开关只发 enabled 这一格，成功后列表以服务端状态为准', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await user.click(
      await screen.findByRole('switch', { name: '启用 Exa' })
    )

    await waitFor(() => {
      expect(stateInputs).toEqual([
        { id: 'exa', enabled: true, aggregate: undefined },
      ])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '启用 Exa' })
      ).toBeChecked()
    })
    expect(toastSuccess).toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('聚合开关只发 aggregate 这一格', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await user.click(
      await screen.findByRole('switch', { name: '参与聚合 Brave' })
    )

    await waitFor(() => {
      expect(stateInputs).toEqual([
        { id: 'brave', enabled: undefined, aggregate: false },
      ])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '参与聚合 Brave' })
      ).not.toBeChecked()
    })
  })

  it('下移发完整新排列，成功后顺序与首尾禁用状态跟着换', async () => {
    const user = userEvent.setup()
    const { client, orderInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await user.click(
      await screen.findByRole('button', { name: '下移 Tavily' })
    )

    await waitFor(() => {
      expect(orderInputs).toEqual([{ ids: ['brave', 'tavily'] }])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: '下移 Tavily' })
      ).toBeDisabled()
    })
    expect(screen.getByRole('button', { name: '上移 Tavily' })).toBeEnabled()
    expect(
      screen.getByRole('button', { name: '上移 Brave' })
    ).toBeDisabled()
  })

  it('开关失败时 toast 报服务端错误，开关不翻成成功状态', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup({ failState: true })
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await user.click(
      await screen.findByRole('switch', { name: '启用 Exa' })
    )

    await waitFor(() => {
      expect(stateInputs).toHaveLength(1)
      expect(toastError).toHaveBeenCalledWith('搜索源写库失败')
    })
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(
      screen.getByRole('switch', { name: '启用 Exa' })
    ).not.toBeChecked()
  })

  it('失败回包没有机器码头时 toast 显示服务端正文并保持开关原态', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup({ failStateNoCode: true })
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await user.click(
      await screen.findByRole('switch', { name: '启用 Exa' })
    )

    await waitFor(() => {
      expect(stateInputs).toHaveLength(1)
      expect(toastError).toHaveBeenCalledWith(
        expect.stringContaining('e2e forced provider state failure')
      )
    })
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(
      screen.getByRole('switch', { name: '启用 Exa' })
    ).not.toBeChecked()
  })

  it('web-tools 的设置弹框在配置表上方显示搜索源区，其他插件不显示', async () => {
    const user = userEvent.setup()
    const { client } = setup()
    const item: ConfigItem = create(ConfigItemSchema, {
      key: 'WEB_TOOLS_SEARCH_PROVIDERS',
      label: 'Web 搜索源',
      value: 'tavily,brave',
      source: 'database',
      group: 'gateway',
      pluginId: 'web-tools',
    })
    const webTools: Plugin = create(PluginSchema, {
      id: 'web-tools',
      label: 'Web 工具',
      builtin: true,
    })
    const other: Plugin = create(PluginSchema, {
      id: 'other',
      label: '别的插件',
    })
    renderWithClient({
      client,
      children: (
        <>
          <PluginSettingsButton
            plugin={webTools}
            items={[item]}
            loading={false}
            error={null}
            pendingRestart={false}
            onRetry={() => {}}
          />
          <PluginSettingsButton
            plugin={other}
            items={[]}
            loading={false}
            error={null}
            pendingRestart={false}
            onRetry={() => {}}
          />
        </>
      ),
    })

    await user.click(
      screen.getByRole('button', { name: 'Web 工具 的插件设置' })
    )
    expect(await screen.findByText('搜索源')).toBeInTheDocument()
    await screen.findByRole('switch', { name: '启用 Tavily' })

    await user.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => {
      expect(screen.queryByText('搜索源')).toBeNull()
    })

    await user.click(
      screen.getByRole('button', { name: '别的插件 的插件设置' })
    )
    await waitFor(() => {
      expect(screen.queryByText('搜索源')).toBeNull()
    })
  })
})
