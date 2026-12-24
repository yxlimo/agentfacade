import { create } from '@bufbuild/protobuf'
import { Code, ConnectError } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  AddWebToolProviderResponseSchema,
  ListWebToolProviderTemplatesResponseSchema,
  ListWebToolProvidersResponseSchema,
  RemoveWebToolProviderResponseSchema,
  SetWebToolProviderOrderResponseSchema,
  SetWebToolProviderStateResponseSchema,
  WebToolProviderSchema,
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
          }),
        ),
      }),
    ListWebToolProviderTemplates: () =>
      create(ListWebToolProviderTemplatesResponseSchema, {
        templates,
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
  })
  return { client, state, stateInputs, orderInputs, addInputs, removeInputs }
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
  it('侧边栏可进入，表格列出 label、id、能力、状态与顺序，未启用时聚合与上下移禁用', async () => {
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
    // 顺序列：已启用为 1-based，未启用为 —
    expect(screen.getByText('1')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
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
    expect(screen.getByText('3')).toBeInTheDocument()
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
})
