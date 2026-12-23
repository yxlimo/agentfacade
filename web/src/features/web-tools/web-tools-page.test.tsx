import { create } from '@bufbuild/protobuf'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import {
  ListWebToolProvidersResponseSchema,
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

function setup(initial?: ProviderState[]) {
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
  return { client, state, stateInputs, orderInputs }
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
})
