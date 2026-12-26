import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AddWebToolProviderResponseSchema,
  ConfigItemSchema,
  ListConfigResponseSchema,
  ListWebToolProviderTemplatesResponseSchema,
  ListWebToolProvidersResponseSchema,
  PluginSchema,
  RemoveWebToolProviderResponseSchema,
  SetConfigResponseSchema,
  SetWebToolProviderOrderResponseSchema,
  SetWebToolProviderStateResponseSchema,
  TestWebToolProviderResponseSchema,
  WebToolProviderConfigFieldSchema,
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
  options: {
    failState?: boolean
    failStateNoCode?: boolean
    failAddAlreadyAdded?: boolean
    failRemoveNotAdded?: boolean
  } = {},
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
  const addInputs: { id: string | undefined }[] = []
  const removeInputs: { id: string | undefined }[] = []
  const templates = [
    { id: 'tavily', label: 'Tavily', capabilities: ['recency'] },
    { id: 'brave', label: 'Brave', capabilities: ['recency'] },
    { id: 'exa', label: 'Exa', capabilities: ['recency'] },
    { id: 'duckduckgo', label: 'DuckDuckGo', capabilities: ['recency'] },
  ]
  const tavilyFields = [
    create(WebToolProviderConfigFieldSchema, {
      key: 'WEB_TOOLS_TAVILY_API_KEY',
      label: 'Tavily API KEY',
      type: 'string',
      secret: true,
    }),
  ]
  const configInputs: { key: string; value: string; clear: boolean }[] = []
  const testInputs: { id: string; query: string; numResults: number }[] = []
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
            configFields: provider.id === 'tavily' ? tavilyFields : [],
          })
        ),
      }),
    ListWebToolProviderTemplates: () =>
      create(ListWebToolProviderTemplatesResponseSchema, { templates }),
    AddWebToolProvider: (input) => {
      addInputs.push({ id: input.id })
      if (options.failAddAlreadyAdded) {
        throw new ConnectError('服务端事实句', Code.FailedPrecondition, {
          'buddy-error': 'WEB_TOOL_PROVIDER_ALREADY_ADDED',
        })
      }
      if (state.some((provider) => provider.id === input.id)) {
        throw new ConnectError('服务端事实句', Code.FailedPrecondition, {
          'buddy-error': 'WEB_TOOL_PROVIDER_ALREADY_ADDED',
        })
      }
      const template = templates.find((item) => item.id === input.id)
      if (!template) throw new ConnectError('服务端事实句', Code.NotFound)
      state.push({
        id: template.id,
        label: template.label,
        enabled: true,
        aggregate: true,
      })
      renumber()
      return create(AddWebToolProviderResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
    RemoveWebToolProvider: (input) => {
      removeInputs.push({ id: input.id })
      if (options.failRemoveNotAdded) {
        throw new ConnectError('服务端事实句', Code.FailedPrecondition, {
          'buddy-error': 'WEB_TOOL_PROVIDER_NOT_ADDED',
        })
      }
      const index = state.findIndex((provider) => provider.id === input.id)
      if (index < 0) {
        throw new ConnectError('服务端事实句', Code.FailedPrecondition, {
          'buddy-error': 'WEB_TOOL_PROVIDER_NOT_ADDED',
        })
      }
      state.splice(index, 1)
      renumber()
      return create(RemoveWebToolProviderResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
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
    ListConfig: () =>
      create(ListConfigResponseSchema, { items: [] }),
    SetConfig: (input) => {
      configInputs.push({
        key: input.key ?? '',
        value: input.value ?? '',
        clear: input.clear ?? false,
      })
      return create(SetConfigResponseSchema, { ok: true, message: '已保存' })
    },
    TestWebToolProvider: (input) => {
      testInputs.push({
        id: input.id ?? '',
        query: input.query ?? '',
        numResults: input.numResults ?? 0,
      })
      return create(TestWebToolProviderResponseSchema, {
        ok: true,
        message: '测试成功',
        result: '共享区搜索结果',
        durationMs: 1200n,
        contentBytes: 1024n,
        itemCount: 2,
      })
    },
  })
  return {
    client,
    state,
    stateInputs,
    orderInputs,
    addInputs,
    removeInputs,
    configInputs,
    testInputs,
  }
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
      screen.getAllByRole('button', { name: '编辑' })[0]
    )
    expect(await screen.findByText('搜索源')).toBeInTheDocument()
    await screen.findByRole('switch', { name: '启用 Tavily' })

    await user.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => {
      expect(screen.queryByText('搜索源')).toBeNull()
    })

    await user.click(
      screen.getAllByRole('button', { name: '编辑' })[1]
    )
    await waitFor(() => {
      expect(screen.queryByText('搜索源')).toBeNull()
    })
  })

  it('未添加模板不在设置区主列表，添加弹窗只列未添加模板，添加后行出现且不再可选', async () => {
    const user = userEvent.setup()
    const { client, addInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await screen.findByRole('switch', { name: '启用 Tavily' })
    expect(screen.queryByText('DuckDuckGo')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('switch', { name: '启用 DuckDuckGo' }),
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    await user.click(
      await screen.findByRole('combobox', { name: '搜索源' }),
    )
    expect(
      await screen.findByRole('option', { name: 'DuckDuckGo' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Tavily' })).toBeNull()
    expect(screen.queryByRole('option', { name: 'Exa' })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'DuckDuckGo' }))
    await user.click(screen.getByRole('button', { name: '添加' }))

    await waitFor(() => {
      expect(addInputs).toEqual([{ id: 'duckduckgo' }])
      expect(
        screen.getByRole('switch', { name: '启用 DuckDuckGo' }),
      ).toBeChecked()
    })
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    expect(
      await screen.findByText('没有可添加的搜索源'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
  })

  it('移除已停用行要先确认，确认后行消失并回到添加弹窗可选模板', async () => {
    const user = userEvent.setup()
    const { client, removeInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await screen.findByRole('switch', { name: '启用 Exa' })
    await user.click(screen.getByRole('button', { name: '移除 Exa' }))
    expect(
      await screen.findByRole('heading', { name: '移除 Exa？' }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })
    expect(removeInputs).toEqual([])
    expect(
      screen.getByRole('switch', { name: '启用 Exa' }),
    ).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: '移除 Exa' }))
    await screen.findByRole('heading', { name: '移除 Exa？' })
    await user.click(screen.getByRole('button', { name: '移除' }))
    await waitFor(() => {
      expect(removeInputs).toEqual([{ id: 'exa' }])
      expect(
        screen.queryByRole('switch', { name: '启用 Exa' }),
      ).not.toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    await user.click(
      await screen.findByRole('combobox', { name: '搜索源' }),
    )
    expect(
      await screen.findByRole('option', { name: 'Exa' }),
    ).toBeInTheDocument()
  })

  it('移除失败时 toast 报码表文案，行仍留在设置区', async () => {
    const user = userEvent.setup()
    const { client, removeInputs } = setup({ failRemoveNotAdded: true })
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    await screen.findByRole('switch', { name: '启用 Tavily' })
    await user.click(screen.getByRole('button', { name: '移除 Tavily' }))
    await screen.findByRole('heading', { name: '移除 Tavily？' })
    await user.click(screen.getByRole('button', { name: '移除' }))

    await waitFor(() => {
      expect(removeInputs).toEqual([{ id: 'tavily' }])
      expect(toastError).toHaveBeenCalledWith('这个搜索源还没有添加')
    })
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(
      screen.getByRole('switch', { name: '启用 Tavily' }),
    ).toBeChecked()
  })

  it('共享搜索源区每行提供配置与测试入口，配置走 SetConfig、测试显示结果与统计', async () => {
    const user = userEvent.setup({ delay: null })
    const { client, configInputs, testInputs } = setup()
    renderWithClient({ client, children: <WebSearchSourcesSection /> })

    const tavilyRow = await screen.findByRole('listitem', { name: 'Tavily' })
    await user.click(within(tavilyRow).getByRole('button', { name: '编辑' }))
    const configDialog = await screen.findByRole('dialog', {
      name: '编辑 Tavily',
    })
    expect(
      within(configDialog).getByText('Tavily API KEY')
    ).toBeInTheDocument()
    const secretRow = within(configDialog)
      .getByText('Tavily API KEY')
      .closest('tr')!
    await user.click(within(secretRow).getByRole('button', { name: '改' }))
    const editDialog = await screen.findByRole('dialog')
    await user.type(
      within(editDialog).getByLabelText('新值'),
      'sk-TESTONLY0000000000' // privacy:allow — 编造的样例
    )
    await user.click(within(editDialog).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(configInputs).toEqual([
        {
          key: 'WEB_TOOLS_TAVILY_API_KEY',
          value: 'sk-TESTONLY0000000000', // privacy:allow — 编造的样例
          clear: false,
        },
      ])
    })
    await user.click(
      within(configDialog).getByRole('button', { name: '取消' })
    )

    await user.click(screen.getByRole('button', { name: '测试' }))
    const testDialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    await user.type(within(testDialog).getByLabelText('关键词'), '合成关键词')
    await user.click(within(testDialog).getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(testInputs).toEqual([
        { id: 'tavily', query: '合成关键词', numResults: 0 },
      ])
    })
    expect(within(testDialog).getByText('共享区搜索结果')).toBeInTheDocument()
    expect(within(testDialog).getByText('搜索到 2 个条目')).toBeInTheDocument()
    expect(within(testDialog).getByText('返回内容 1 KB')).toBeInTheDocument()
    expect(within(testDialog).getByText('耗时 1.2 秒')).toBeInTheDocument()
  })
})
