import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  AddWebToolProviderResponseSchema,
  ConfigItemSchema,
  ConfigKind,
  ConfigUnit,
  ListConfigResponseSchema,
  ListWebToolProviderTemplatesResponseSchema,
  ListWebToolProvidersResponseSchema,
  RemoveWebToolProviderResponseSchema,
  SetConfigResponseSchema,
  SetWebToolProviderOrderResponseSchema,
  SetWebToolProviderStateResponseSchema,
  TestWebToolProviderResponseSchema,
  WebToolProviderConfigFieldSchema,
  WebToolProviderSchema,
  WebToolProviderTemplateSchema,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { AdminClientProvider } from '@/features/auth/client-provider'
import { createAppRouter } from '@/router'
import { mockAdminClient } from '@/test/mock-transport'
import { makeTestQueryClient } from '@/test/render'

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
  capabilities: string[]
  enabled: boolean
  aggregate: boolean
}

function providerError(code: string): ConnectError {
  return new ConnectError('服务端事实句', Code.FailedPrecondition, {
    'buddy-error': code,
  })
}

function setup(
  initial?: ProviderState[],
  options: {
    failAddAlreadyAdded?: boolean
    failRemoveNotAdded?: boolean
    failTest?: boolean
    testResult?: { ok: boolean; message: string; result: string }
  } = {},
) {
  const state: ProviderState[] = initial ?? [
    {
      id: 'tavily',
      label: 'Tavily',
      capabilities: ['search', 'recency'],
      enabled: true,
      aggregate: true,
    },
    {
      id: 'brave',
      label: 'Brave',
      capabilities: ['search'],
      enabled: true,
      aggregate: true,
    },
    {
      id: 'exa',
      label: 'Exa',
      capabilities: [],
      enabled: false,
      aggregate: false,
    },
  ]
  const stateInputs: {
    id?: string
    enabled?: boolean
    aggregate?: boolean
  }[] = []
  const orderInputs: { ids: string[] }[] = []
  const addInputs: { id: string | undefined }[] = []
  const removeInputs: { id: string | undefined }[] = []
  const templates: Omit<ProviderState, 'enabled' | 'aggregate'>[] = [
    { id: 'tavily', label: 'Tavily', capabilities: ['search', 'recency'] },
    { id: 'brave', label: 'Brave', capabilities: ['search'] },
    { id: 'exa', label: 'Exa', capabilities: [] },
    { id: 'duckduckgo', label: 'DuckDuckGo', capabilities: ['search'] },
  ]

  const tavilyFields = [
    create(WebToolProviderConfigFieldSchema, {
      key: 'WEB_TOOLS_TAVILY_API_KEY',
      label: 'Tavily API KEY',
      type: 'string',
      secret: true,
    }),
    create(WebToolProviderConfigFieldSchema, {
      key: 'WEB_TOOLS_TAVILY_TIMEOUT',
      label: 'Tavily 超时',
      type: 'number',
      fallback: '10',
    }),
  ]
  const duckduckgoFields = [
    create(WebToolProviderConfigFieldSchema, {
      key: 'WEB_TOOLS_DDG_URL',
      label: 'DuckDuckGo 地址',
      type: 'string',
      fallback: 'https://ddg.example',
    }),
  ]
  const configValues = new Map<string, string>([
    ['WEB_TOOLS_TAVILY_TIMEOUT', '15'],

  ])
  const setConfigInputs: { key: string; value: string; clear: boolean }[] = []
  const testInputs: { id: string; query: string; numResults: number }[] = []

  const orderOf = (provider: ProviderState) => {
    const enabled = state.filter((item) => item.enabled)
    const index = enabled.indexOf(provider)
    return provider.enabled && index >= 0 ? index + 1 : 0
  }

  const client = mockAdminClient({
    ListWebToolProviders: () =>
      create(ListWebToolProvidersResponseSchema, {
        providers: state.map((provider) =>
          create(WebToolProviderSchema, {
            id: provider.id,
            label: provider.label,
            capabilities: provider.capabilities,
            enabled: provider.enabled,
            aggregate: provider.enabled && provider.aggregate,
            order: orderOf(provider),
            configFields: provider.id === 'tavily' ? tavilyFields : [],
          }),
        ),
      }),
    ListWebToolProviderTemplates: () =>
      create(ListWebToolProviderTemplatesResponseSchema, {
        templates: templates.map((template) =>
          create(WebToolProviderTemplateSchema, {
            ...template,
            configFields:
              template.id === 'duckduckgo' ? duckduckgoFields : [],
          })
        ),
      }),
    AddWebToolProvider: (input) => {
      addInputs.push({ id: input.id })
      if (options.failAddAlreadyAdded) {
        throw providerError('WEB_TOOL_PROVIDER_ALREADY_ADDED')
      }
      if (state.some((provider) => provider.id === input.id)) {
        throw providerError('WEB_TOOL_PROVIDER_ALREADY_ADDED')
      }
      const template = templates.find((item) => item.id === input.id)
      if (!template) throw providerError('WEB_TOOL_PROVIDER_UNKNOWN')
      state.push({ ...template, enabled: true, aggregate: true })
      return create(AddWebToolProviderResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
    RemoveWebToolProvider: (input) => {
      removeInputs.push({ id: input.id })
      if (options.failRemoveNotAdded) {
        throw providerError('WEB_TOOL_PROVIDER_NOT_ADDED')
      }
      const index = state.findIndex((provider) => provider.id === input.id)
      if (index < 0) throw providerError('WEB_TOOL_PROVIDER_NOT_ADDED')
      state.splice(index, 1)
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
      return create(SetWebToolProviderOrderResponseSchema, {
        ok: true,
        message: '已保存',
      })
    },
    ListConfig: () =>
      create(ListConfigResponseSchema, {
        items: Array.from(configValues.entries()).map(([key, value]) =>
          create(ConfigItemSchema, {
            key,
            label: key,
            value,
            source: 'database',
            fallback: '',
            kind: ConfigKind.STRING,
            unit: ConfigUnit.UNSPECIFIED,
          })
        ),
      }),
    SetConfig: (input) => {
      setConfigInputs.push({
        key: input.key ?? '',
        value: input.value ?? '',
        clear: input.clear ?? false,
      })
      if (input.clear) configValues.delete(input.key ?? '')
      else configValues.set(input.key ?? '', input.value ?? '')
      return create(SetConfigResponseSchema, { ok: true, message: '已保存' })
    },
    TestWebToolProvider: (input) => {
      testInputs.push({
        id: input.id ?? '',
        query: input.query ?? '',
        numResults: input.numResults ?? 0,
      })
      if (options.failTest) {
        throw new ConnectError('测试请求失败', Code.Internal)
      }
      return create(TestWebToolProviderResponseSchema, options.testResult ?? {
        ok: true,
        message: '测试成功',
        result: '合成搜索结果',
        durationMs: 1500n,
        contentBytes: 2048n,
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
    setConfigInputs,
    testInputs,
  }
}

type MockClient = ReturnType<typeof setup>['client']

function renderWebToolsPage(client: MockClient) {
  const queryClient = makeTestQueryClient()
  const router = createAppRouter(queryClient)
  render(
    <QueryClientProvider client={queryClient}>
      <AdminClientProvider client={client}>
        <RouterProvider router={router} />
      </AdminClientProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  toastSuccess.mockClear()
  toastError.mockClear()
})

afterEach(() => {
  window.history.pushState({}, '', '/')
})

describe('Web 工具页', () => {
  it('侧边栏可进入，表格状态列只放徽章、启用开关独立成列且没有顺序列', async () => {
    const { client } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    expect(
      await screen.findByRole('switch', { name: '启用 Tavily' }),
    ).toBeChecked()
    expect(screen.getByRole('link', { name: 'Web 工具' })).toHaveAttribute(
      'href',
      expect.stringContaining('/web-tools'),
    )
    expect(screen.getByText('Tavily')).toBeInTheDocument()
    expect(screen.getByText('tavily')).toBeInTheDocument()
    expect(screen.getByText('search, recency')).toBeInTheDocument()
    expect(screen.getAllByText('已启用')).toHaveLength(2)
    expect(screen.getAllByText('未启用')).toHaveLength(1)
    expect(
      screen.getByRole('switch', { name: '启用 Exa' }),
    ).not.toBeChecked()
    expect(
      screen.getByRole('switch', { name: '参与聚合 Exa' }),
    ).toBeDisabled()
    expect(screen.getByRole('button', { name: '上移 Tavily' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下移 Brave' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上移 Exa' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下移 Exa' })).toBeDisabled()
    expect(
      screen.queryByRole('columnheader', { name: '顺序' })
    ).not.toBeInTheDocument()
    expect(
      screen.getByText('POST /v1/web/search、POST /v1/web/fetch')
    ).toBeInTheDocument()
    const table = screen.getByRole('table') as HTMLTableElement
    const stateCell = table.rows[1].cells[2]
    expect(stateCell).toHaveTextContent('已启用')
    expect(within(stateCell).queryByRole('switch')).not.toBeInTheDocument()
    const enabledCell = table.rows[1].cells[3]
    expect(within(enabledCell).getByRole('switch', { name: '启用 Tavily' })).toBeChecked()
    expect(table.rows[3].cells[2]).toHaveTextContent('未启用')
    expect(within(table.rows[3].cells[2]).queryByRole('switch')).not.toBeInTheDocument()
  })

  it('空列表时显示空态，不渲染开关', async () => {
    const { client } = setup([])
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    expect(await screen.findByText('还没有搜索源')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '添加搜索源' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Tavily')).not.toBeInTheDocument()
  })

  it('启用只发 enabled 这一格，成功后以服务端刷新为准状态保持', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await user.click(
      await screen.findByRole('switch', { name: '启用 Exa' }),
    )

    await waitFor(() => {
      expect(stateInputs).toEqual([
        { id: 'exa', enabled: true, aggregate: undefined },
      ])
    })
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: '启用 Exa' })).toBeChecked()
    })
    expect(screen.getAllByText('已启用')).toHaveLength(3)
    expect(screen.queryByText('未启用')).not.toBeInTheDocument()
    expect(toastSuccess).toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('停用只发 enabled 这一格，成功后徽章与聚合开关跟着服务端状态走', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await user.click(
      await screen.findByRole('switch', { name: '启用 Brave' }),
    )

    await waitFor(() => {
      expect(stateInputs).toEqual([
        { id: 'brave', enabled: false, aggregate: undefined },
      ])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '启用 Brave' }),
      ).not.toBeChecked()
    })
    expect(screen.getByRole('switch', { name: '参与聚合 Brave' })).toBeDisabled()
    expect(screen.getAllByText('未启用')).toHaveLength(2)
  })

  it('聚合开关只发 aggregate 这一格，刷新后保持服务端值', async () => {
    const user = userEvent.setup()
    const { client, stateInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await user.click(
      await screen.findByRole('switch', { name: '参与聚合 Brave' }),
    )

    await waitFor(() => {
      expect(stateInputs).toEqual([
        { id: 'brave', enabled: undefined, aggregate: false },
      ])
    })
    await waitFor(() => {
      expect(
        screen.getByRole('switch', { name: '参与聚合 Brave' }),
      ).not.toBeChecked()
    })
  })

  it('下移发完整新排列，刷新后顺序与首尾禁用状态跟着换', async () => {
    const user = userEvent.setup()
    const { client, orderInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await user.click(
      await screen.findByRole('button', { name: '下移 Tavily' }),
    )

    await waitFor(() => {
      expect(orderInputs).toEqual([{ ids: ['brave', 'tavily'] }])
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '下移 Tavily' })).toBeDisabled()
    })
    expect(screen.getByRole('button', { name: '上移 Tavily' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '上移 Brave' })).toBeDisabled()
  })

  it('未添加模板不在主列表，添加弹窗只列未添加模板，添加后新行在末尾且默认启用聚合', async () => {
    const user = userEvent.setup()
    const { client, addInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await screen.findByRole('switch', { name: '启用 Tavily' })
    expect(screen.queryByText('DuckDuckGo')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('switch', { name: '启用 DuckDuckGo' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: '添加搜索源' }),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    expect(
      await screen.findByRole('heading', { name: '添加搜索源' }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('combobox', { name: '搜索源' }))
    expect(
      await screen.findByRole('option', { name: 'DuckDuckGo' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Tavily' })).toBeNull()
    expect(screen.queryByRole('option', { name: 'Brave' })).toBeNull()
    expect(screen.queryByRole('option', { name: 'Exa' })).toBeNull()
    await user.click(screen.getByRole('option', { name: 'DuckDuckGo' }))

    await user.click(screen.getByRole('button', { name: '添加' }))
    await waitFor(() => {
      expect(addInputs).toEqual([{ id: 'duckduckgo' }])
      expect(
        screen.getByRole('switch', { name: '启用 DuckDuckGo' }),
      ).toBeChecked()
    })
    expect(
      screen.getByRole('switch', { name: '参与聚合 DuckDuckGo' }),
    ).toBeChecked()
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    // 已添加后弹窗不再可选：没有模板可选时显示提示并禁用添加
    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    expect(
      await screen.findByText('没有可添加的搜索源'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '取消' }))
  })

  it('重复添加返回错误码时 toast 报已添加，行不进主列表', async () => {
    const user = userEvent.setup()
    const { client, addInputs } = setup(undefined, {
      failAddAlreadyAdded: true,
    })
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await screen.findByRole('switch', { name: '启用 Tavily' })
    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    await user.click(
      await screen.findByRole('combobox', { name: '搜索源' }),
    )
    await user.click(
      await screen.findByRole('option', { name: 'DuckDuckGo' }),
    )
    await user.click(screen.getByRole('button', { name: '添加' }))

    await waitFor(() => {
      expect(addInputs).toEqual([{ id: 'duckduckgo' }])
      expect(toastError).toHaveBeenCalledWith('这个搜索源已经添加了')
    })
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('switch', { name: '启用 DuckDuckGo' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('取消移除不发请求，确认移除后行消失并回到添加弹窗可选模板', async () => {
    const user = userEvent.setup()
    const { client, removeInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await screen.findByRole('switch', { name: '启用 Brave' })
    await user.click(screen.getByRole('button', { name: '移除 Brave' }))
    expect(
      await screen.findByRole('heading', { name: '移除 Brave？' }),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })
    expect(removeInputs).toEqual([])
    expect(screen.getByRole('switch', { name: '启用 Brave' })).toBeChecked()

    await user.click(screen.getByRole('button', { name: '移除 Brave' }))
    await screen.findByRole('heading', { name: '移除 Brave？' })
    await user.click(screen.getByRole('button', { name: '移除' }))
    await waitFor(() => {
      expect(removeInputs).toEqual([{ id: 'brave' }])
      expect(
        screen.queryByRole('switch', { name: '启用 Brave' }),
      ).not.toBeInTheDocument()
    })
    expect(screen.queryByText('Brave')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '添加搜索源' }))
    await user.click(
      await screen.findByRole('combobox', { name: '搜索源' }),
    )
    expect(
      await screen.findByRole('option', { name: 'Brave' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('option', { name: 'DuckDuckGo' }),
    ).toBeInTheDocument()
  })

  it('移除失败时 toast 报服务端错误，行仍留在主列表', async () => {
    const user = userEvent.setup()
    const { client, removeInputs } = setup(undefined, {
      failRemoveNotAdded: true,
    })
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await screen.findByRole('switch', { name: '启用 Exa' })
    await user.click(screen.getByRole('button', { name: '移除 Exa' }))
    await screen.findByRole('heading', { name: '移除 Exa？' })
    await user.click(screen.getByRole('button', { name: '移除' }))

    await waitFor(() => {
      expect(removeInputs).toEqual([{ id: 'exa' }])
      expect(toastError).toHaveBeenCalledWith('这个搜索源还没有添加')
    })
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(screen.getByRole('switch', { name: '启用 Exa' })).toBeInTheDocument()
    expect(screen.getAllByText('未启用')).toHaveLength(1)
  })

  it('配置弹框按 config_fields 读 ListConfig 并写 SetConfig，敏感项留空不改、清回默认发 clear', async () => {
    const user = userEvent.setup({ delay: null })
    const { client, setConfigInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    const tavilyRow = (await screen.findByText('Tavily')).closest('tr')!
    await user.click(within(tavilyRow).getByRole('button', { name: '编辑' }))
    const dialog = await screen.findByRole('dialog', { name: '编辑 Tavily' })
    expect(within(dialog).getByText('Tavily API KEY')).toBeInTheDocument()
    expect(within(dialog).getByText('Tavily 超时')).toBeInTheDocument()
    expect(within(dialog).getByText('15')).toBeInTheDocument()

    const secretRow = within(dialog).getByText('Tavily API KEY').closest('tr')!
    expect(within(secretRow).getByText('未设置')).toBeInTheDocument()
    await user.click(within(secretRow).getByRole('button', { name: '改' }))
    const editDialog = await screen.findByRole('dialog')
    const secretInput = within(editDialog).getByLabelText('新值')
    expect(secretInput).toHaveAttribute('type', 'password')
    expect(secretInput).toHaveValue('')
    await user.type(secretInput, 'sk-TESTONLY0000000000') // privacy:allow — 编造的样例
    await user.click(within(editDialog).getByRole('button', { name: '保存' }))
    await waitFor(() => {
      expect(setConfigInputs).toContainEqual({
        key: 'WEB_TOOLS_TAVILY_API_KEY',
        value: 'sk-TESTONLY0000000000', // privacy:allow — 编造的样例
        clear: false,
      })
    })

    const timeoutRow = within(dialog).getByText('Tavily 超时').closest('tr')!
    await user.click(
      within(timeoutRow).getByRole('button', { name: '清回默认' })
    )
    await waitFor(() => {
      expect(setConfigInputs).toContainEqual({
        key: 'WEB_TOOLS_TAVILY_TIMEOUT',
        value: '',
        clear: true,
      })
    })
  })

  it('测试弹框发 TestWebToolProvider 并如实显示 ok、message、result 与统计', async () => {
    const user = userEvent.setup({ delay: null })
    const { client, testInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    const testButton = await screen.findByRole('button', { name: '测试' })
    await waitFor(() => expect(testButton).toBeEnabled())
    await user.click(testButton)
    const dialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    await user.type(
      within(dialog).getByLabelText('关键词'),
      '合成关键词'
    )
    await user.click(within(dialog).getByRole('button', { name: '测试' }))

    await waitFor(() => {
      expect(testInputs).toEqual([
        { id: 'tavily', query: '合成关键词', numResults: 0 },
      ])
    })
    expect(within(dialog).getByText('成功')).toBeInTheDocument()
    expect(within(dialog).getByText('测试成功')).toBeInTheDocument()
    expect(within(dialog).getByText('合成搜索结果')).toBeInTheDocument()
    expect(within(dialog).getByText('搜索到 2 个条目')).toBeInTheDocument()
    expect(within(dialog).getByText('返回内容 2 KB')).toBeInTheDocument()
    expect(within(dialog).getByText('耗时 1.5 秒')).toBeInTheDocument()
  })

  it('测试失败时如实显示 ok=false 的 message', async () => {
    const user = userEvent.setup({ delay: null })
    const failed = setup(undefined, {
      testResult: { ok: false, message: '上游拒绝了请求', result: '' },
    })
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(failed.client)

    const testButton = await screen.findByRole('button', { name: '测试' })
    await waitFor(() => expect(testButton).toBeEnabled())
    await user.click(testButton)
    const dialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    await user.type(within(dialog).getByLabelText('关键词'), '合成关键词')
    await user.click(within(dialog).getByRole('button', { name: '测试' }))
    expect(await within(dialog).findByText('失败')).toBeInTheDocument()
    expect(within(dialog).getByText('上游拒绝了请求')).toBeInTheDocument()
  })

  it('测试传输报错时显示服务端错误，不吞掉', async () => {
    const user = userEvent.setup({ delay: null })
    const errored = setup(undefined, { failTest: true })
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(errored.client)

    const testButton = await screen.findByRole('button', { name: '测试' })
    await waitFor(() => expect(testButton).toBeEnabled())
    await user.click(testButton)
    const dialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    await user.type(within(dialog).getByLabelText('关键词'), '合成关键词')
    await user.click(within(dialog).getByRole('button', { name: '测试' }))
    expect(
      await within(dialog).findByText(/测试请求失败/)
    ).toBeInTheDocument()
  })

  it('测试弹框每次打开不复用上次关键词与结果，且可选停用的搜索源', async () => {
    const user = userEvent.setup({ delay: null })
    const { client, testInputs } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    const testButton = await screen.findByRole('button', { name: '测试' })
    await waitFor(() => expect(testButton).toBeEnabled())
    await user.click(testButton)
    let dialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    await user.type(within(dialog).getByLabelText('关键词'), '第一次')
    await user.click(within(dialog).getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(testInputs).toEqual([
        { id: 'tavily', query: '第一次', numResults: 0 },
      ])
    })
    expect(within(dialog).getByText('合成搜索结果')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    await user.click(screen.getByRole('button', { name: '测试' }))
    dialog = await screen.findByRole('dialog', { name: '测试搜索源' })
    expect(within(dialog).getByLabelText('关键词')).toHaveValue('')
    expect(within(dialog).queryByText('合成搜索结果')).toBeNull()

    await user.click(within(dialog).getByRole('combobox', { name: '搜索源' }))
    await user.click(await screen.findByRole('option', { name: 'Exa' }))
    await user.type(within(dialog).getByLabelText('关键词'), '第二次')
    await user.click(within(dialog).getByRole('button', { name: '测试' }))
    await waitFor(() => {
      expect(testInputs).toEqual([
        { id: 'tavily', query: '第一次', numResults: 0 },
        { id: 'exa', query: '第二次', numResults: 0 },
      ])
    })
  })

  it('添加模板弹框展示该模板需要的配置字段与默认值', async () => {
    const user = userEvent.setup({ delay: null })
    const { client } = setup()
    window.history.pushState({}, '', '/web-tools')
    renderWebToolsPage(client)

    await user.click(
      await screen.findByRole('button', { name: '添加搜索源' })
    )
    await user.click(await screen.findByRole('combobox', { name: '搜索源' }))
    await user.click(
      await screen.findByRole('option', { name: 'DuckDuckGo' })
    )
    expect(await screen.findByText('DuckDuckGo 地址')).toBeInTheDocument()
    expect(screen.getByText('https://ddg.example')).toBeInTheDocument()
  })
})
