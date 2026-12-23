import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AddMcpServerRequestSchema,
  AddMcpServerResponseSchema,
  DeleteMcpServerRequestSchema,
  DeleteMcpServerResponseSchema,
  ListMcpServersResponseSchema,
  McpServerSchema,
  UpdateMcpServerRequestSchema,
  UpdateMcpServerResponseSchema,
  type McpServer,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { McpPage } from '@/features/mcp'
import i18n from '@/lib/i18n'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: toastError, success: toastSuccess }),
  Toaster: () => null,
}))

function serverOf(
  overrides: {
    id?: string
    label?: string
    url?: string
    authMode?: string
    oauthClientProfile?: string
    endpoint?: string
    builtin?: boolean
    state?: UpstreamState
  } = {}
): McpServer {
  return create(McpServerSchema, {
    id: 'github',
    label: 'GitHub',
    url: 'https://mcp.example.com/mcp',
    authMode: 'oauth',
    endpoint: '/mcp/github',
    ...overrides,
  })
}

describe('McpPage', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    toastSuccess.mockClear()
    toastError.mockClear()
  })

  it('lists, adds, edits and deletes MCP servers through admin RPCs', async () => {
    const user = userEvent.setup()
    let rows: McpServer[] = [serverOf()]
    const add = vi.fn(
      async (input: MessageInitShape<typeof AddMcpServerRequestSchema>) => {
      const row = serverOf({
        id: input.id,
        label: input.label,
        url: input.url,
        authMode: input.authMode,
        endpoint: `/mcp/${input.id}`,
      })
      rows = [...rows, row]
      return create(AddMcpServerResponseSchema, { server: row })
    })
    const update = vi.fn(
      async (input: MessageInitShape<typeof UpdateMcpServerRequestSchema>) => {
      rows = rows.map((row) =>
        row.id === input.id
          ? serverOf({
              id: row.id,
              endpoint: row.endpoint,
              label: input.label,
              url: input.url,
              authMode: input.authMode,
            })
          : row
      )
      return create(UpdateMcpServerResponseSchema, {
        server: rows.find((row) => row.id === input.id)!,
      })
    })
    const remove = vi.fn(
      async (input: MessageInitShape<typeof DeleteMcpServerRequestSchema>) => {
      rows = rows.filter((row) => row.id !== input.id)
      return create(DeleteMcpServerResponseSchema, {})
    })
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, { servers: rows }),
      AddMcpServer: add,
      UpdateMcpServer: update,
      DeleteMcpServer: remove,
    })

    renderWithClient({ client, children: <McpPage /> })

    expect(await screen.findByText('GitHub')).toBeInTheDocument()
    expect(screen.getByText('/mcp/github')).toBeInTheDocument()
    expect(screen.getByText('OAuth')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '新增 MCP 服务器' }))
    await user.type(screen.getByLabelText('服务器 id'), 'linear')
    await user.type(screen.getByLabelText('名字'), 'Linear MCP')
    await user.type(screen.getByLabelText('地址'), 'https://linear.example/mcp')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'linear',
          label: 'Linear MCP',
          url: 'https://linear.example/mcp',
          authMode: 'api_key',
        })
      )
    )
    expect(await screen.findByText('Linear MCP')).toBeInTheDocument()
    expect(screen.getByText('/mcp/linear')).toBeInTheDocument()

    const linearRow = screen.getByText('Linear MCP').closest('tr')!
    await user.click(within(linearRow).getByRole('button', { name: '编辑' }))
    const nameInput = screen.getByLabelText('名字')
    await user.clear(nameInput)
    await user.type(nameInput, 'Linear Renamed')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'linear',
          label: 'Linear Renamed',
          authMode: 'api_key',
        })
      )
    )
    expect(update.mock.calls[0]?.[0]?.newId).toBeUndefined()
    expect(await screen.findByText('Linear Renamed')).toBeInTheDocument()

    const githubRow = screen.getByText('GitHub').closest('tr')!
    await user.click(within(githubRow).getByRole('button', { name: '删除' }))
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'github' }))
    )
    await waitFor(() =>
      expect(screen.queryByText('GitHub')).not.toBeInTheDocument()
    )
    expect(screen.queryByText('/mcp/github')).not.toBeInTheDocument()
    expect(toastSuccess).toHaveBeenCalled()
  })
})

  it('内置服务器显示徽章、删除按钮禁用，编辑时可改 id 并发送 newId', async () => {
    const user = userEvent.setup()
    let rows: McpServer[] = [
      serverOf({
        id: 'web',
        label: 'Web 工具',
        url: 'http://builtin.local/mcp/web',
        authMode: 'api_key',
        endpoint: '/mcp/web',
        builtin: true,
      }),
    ]
    const update = vi.fn(
      async (input: MessageInitShape<typeof UpdateMcpServerRequestSchema>) => {
        const nextId = input.newId || input.id
        rows = rows.map((row) =>
          row.id === input.id
            ? serverOf({
                id: nextId,
                label: input.label,
                url: row.url,
                authMode: row.authMode,
                endpoint: `/mcp/${nextId}`,
                builtin: row.builtin,
              })
            : row
        )
        return create(UpdateMcpServerResponseSchema, { server: rows[0] })
      }
    )
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, { servers: rows }),
      UpdateMcpServer: update,
    })

    renderWithClient({ client, children: <McpPage /> })

    const row = (await screen.findByText('Web 工具')).closest('tr')!
    expect(within(row).getByText('内置')).toBeInTheDocument()
    const deleteButton = within(row).getByRole('button', { name: '删除' })
    expect(deleteButton).toBeDisabled()
    expect(deleteButton).toHaveAttribute('title', '内置服务器不可删除')

    await user.click(within(row).getByRole('button', { name: '编辑' }))
    const dialog = screen.getByRole('dialog', { name: '编辑 MCP 服务器' })
    expect(
      within(dialog).getByText(
        '内置服务器可改服务器 id（旧接入地址立即失效），名字保存后即时生效'
      )
    ).toBeInTheDocument()
    expect(
      within(dialog).getByText('改 id 后旧接入地址立即失效，新地址即时生效')
    ).toBeInTheDocument()
    const idInput = screen.getByLabelText('服务器 id')
    expect(idInput).not.toHaveAttribute('readonly')
    expect(screen.getByLabelText('地址')).toBeDisabled()
    expect(screen.getByLabelText('认证方式')).toBeDisabled()

    await user.clear(idInput)
    await user.type(idInput, 'web-renamed')
    const nameInput = screen.getByLabelText('名字')
    await user.clear(nameInput)
    await user.type(nameInput, 'Web 工具改名')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'web',
          label: 'Web 工具改名',
          url: 'http://builtin.local/mcp/web',
          authMode: 'api_key',
          newId: 'web-renamed',
        })
      )
    )
    await waitFor(() =>
      expect(screen.queryByText('Web 工具')).not.toBeInTheDocument()
    )
    expect(await screen.findByText('Web 工具改名')).toBeInTheDocument()
    expect(screen.getByText('/mcp/web-renamed')).toBeInTheDocument()
    expect(screen.queryByText('/mcp/web')).not.toBeInTheDocument()
  })

  it('内置服务器未改 id 时提交不带 newId', async () => {
    const user = userEvent.setup()
    const update = vi.fn(
      async (input: MessageInitShape<typeof UpdateMcpServerRequestSchema>) =>
        create(UpdateMcpServerResponseSchema, {
          server: serverOf({
            id: input.id,
            label: input.label,
            url: input.url,
            authMode: input.authMode,
            endpoint: `/mcp/${input.id}`,
            builtin: true,
          }),
        })
    )
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            serverOf({
              id: 'web',
              label: 'Web 工具',
              url: 'http://builtin.local/mcp/web',
              authMode: 'api_key',
              endpoint: '/mcp/web',
              builtin: true,
            }),
          ],
        }),
      UpdateMcpServer: update,
    })

    renderWithClient({ client, children: <McpPage /> })

    const row = (await screen.findByText('Web 工具')).closest('tr')!
    await user.click(within(row).getByRole('button', { name: '编辑' }))
    const nameInput = screen.getByLabelText('名字')
    await user.clear(nameInput)
    await user.type(nameInput, '改名')
    await user.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(update).toHaveBeenCalled())
    expect(update.mock.calls[0]?.[0]?.newId).toBeUndefined()
  })

it('新增按钮右边有打开聊天的图标链接，带 MCP 预置提示词并排在新增按钮之后', async () => {
  const client = mockAdminClient({
    ListMcpServers: () =>
      create(ListMcpServersResponseSchema, { servers: [serverOf()] }),
  })

  renderWithClient({ client, children: <McpPage /> })

  expect(await screen.findByText('GitHub')).toBeInTheDocument()
  const link = screen.getByRole('link', { name: '打开聊天' })
  expect(link).toHaveAttribute('title', '打开聊天')
  const url = new URL(link.getAttribute('href')!, 'http://localhost')
  expect(url.pathname.endsWith('/chat')).toBe(true)
  expect(url.searchParams.get('prompt')).toBe('帮我新增一个MCP：')

  const addButton = screen.getByRole('button', { name: '新增 MCP 服务器' })
  expect(
    addButton.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
})


it('按后端 state 显示状态徽章', async () => {
  const client = mockAdminClient({
    ListMcpServers: () =>
      create(ListMcpServersResponseSchema, {
        servers: [
          serverOf({ id: 'ready-srv', label: '就绪服务', state: UpstreamState.READY }),
          serverOf({
            id: 'exp-srv',
            label: '过期服务',
            state: UpstreamState.CREDENTIAL_EXPIRED,
          }),
          serverOf({ id: 'off-srv', label: '停用服务', state: UpstreamState.DISABLED }),
        ],
      }),
  })

  renderWithClient({ client, children: <McpPage /> })

  expect(await screen.findByText('状态')).toBeInTheDocument()
  const readyRow = screen.getByText('就绪服务').closest('tr')!
  expect(within(readyRow).getByText('就绪')).toBeInTheDocument()
  const expiredRow = screen.getByText('过期服务').closest('tr')!
  expect(within(expiredRow).getByText('登录过期了')).toBeInTheDocument()
  const disabledRow = screen.getByText('停用服务').closest('tr')!
  expect(within(disabledRow).getByText('已停用')).toBeInTheDocument()
})

it('OAuth 客户端档案仅在 OAuth 模式显示，切换模式保留选择，编辑回填且可选回默认', async () => {
  const user = userEvent.setup()
  let rows: McpServer[] = [
    serverOf({
      id: 'figma',
      label: 'Figma',
      authMode: 'oauth',
      oauthClientProfile: 'opencode',
      endpoint: '/mcp/figma',
    }),
  ]
  const add = vi.fn(
    async (input: MessageInitShape<typeof AddMcpServerRequestSchema>) => {
      const row = serverOf({
        id: input.id,
        label: input.label,
        url: input.url,
        authMode: input.authMode,
        oauthClientProfile: input.oauthClientProfile,
        endpoint: `/mcp/${input.id}`,
      })
      rows = [...rows, row]
      return create(AddMcpServerResponseSchema, { server: row })
    }
  )
  const update = vi.fn(
    async (input: MessageInitShape<typeof UpdateMcpServerRequestSchema>) => {
      rows = rows.map((row) =>
        row.id === input.id
          ? serverOf({
              ...row,
              label: input.label,
              url: input.url,
              authMode: input.authMode,
              oauthClientProfile: input.oauthClientProfile,
            })
          : row
      )
      return create(UpdateMcpServerResponseSchema, {
        server: rows.find((row) => row.id === input.id)!,
      })
    }
  )
  const client = mockAdminClient({
    ListMcpServers: () =>
      create(ListMcpServersResponseSchema, { servers: rows }),
    AddMcpServer: add,
    UpdateMcpServer: update,
  })

  renderWithClient({ client, children: <McpPage /> })

  const figmaRow = (await screen.findByText('Figma')).closest('tr')!
  await user.click(within(figmaRow).getByRole('button', { name: '编辑' }))
  expect(
    screen.getByRole('combobox', { name: 'OAuth 客户端档案' })
  ).toHaveTextContent('opencode')
  expect(
    screen.getByText(
      '所选档案决定动态客户端注册时上报的客户端身份与回调地址，部分服务按客户端白名单识别'
    )
  ).toBeInTheDocument()

  // 改选 Claude Code 后保存发送档案 id 而非自由文本
  await user.click(screen.getByRole('combobox', { name: 'OAuth 客户端档案' }))
  await user.click(await screen.findByRole('option', { name: 'Claude Code' }))
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'figma', oauthClientProfile: 'claude-code' })
    )
  )

  // 重开回填新档案；切到 API Key 隐藏成立，切回 OAuth 选择不丢
  await user.click(within(figmaRow).getByRole('button', { name: '编辑' }))
  expect(
    screen.getByRole('combobox', { name: 'OAuth 客户端档案' })
  ).toHaveTextContent('Claude Code')
  await user.click(screen.getByRole('combobox', { name: '认证方式' }))
  await user.click(await screen.findByRole('option', { name: 'API Key' }))
  expect(
    screen.queryByRole('combobox', { name: 'OAuth 客户端档案' })
  ).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: '认证方式' }))
  await user.click(await screen.findByRole('option', { name: 'OAuth' }))
  expect(
    screen.getByRole('combobox', { name: 'OAuth 客户端档案' })
  ).toHaveTextContent('Claude Code')

  // 选回默认档案后保存发送 default
  await user.click(screen.getByRole('combobox', { name: 'OAuth 客户端档案' }))
  await user.click(
    await screen.findByRole('option', { name: '默认（AgentFacade）' })
  )
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'figma', oauthClientProfile: 'default' })
    )
  )

  // 新增：默认 API Key 不显示该字段；切到 OAuth 后预选默认档案，改选后随保存发送
  await user.click(screen.getByRole('button', { name: '新增 MCP 服务器' }))
  expect(
    screen.queryByRole('combobox', { name: 'OAuth 客户端档案' })
  ).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: '认证方式' }))
  await user.click(await screen.findByRole('option', { name: 'OAuth' }))
  await user.type(screen.getByLabelText('服务器 id'), 'notion')
  await user.type(screen.getByLabelText('名字'), 'Notion')
  await user.type(screen.getByLabelText('地址'), 'https://notion.example/mcp')
  expect(
    screen.getByRole('combobox', { name: 'OAuth 客户端档案' })
  ).toHaveTextContent('默认（AgentFacade）')
  await user.click(screen.getByRole('combobox', { name: 'OAuth 客户端档案' }))
  await user.click(await screen.findByRole('option', { name: 'opencode' }))
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() =>
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'notion',
        authMode: 'oauth',
        oauthClientProfile: 'opencode',
      })
    )
  )
})


it('未知或空档案回填默认值，API Key 模式保存时保留已存档案', async () => {
  const user = userEvent.setup()
  const update = vi.fn(
    async (input: MessageInitShape<typeof UpdateMcpServerRequestSchema>) =>
      create(UpdateMcpServerResponseSchema, {
        server: serverOf({
          id: input.id,
          label: input.label,
          url: input.url,
          authMode: input.authMode,
          oauthClientProfile: input.oauthClientProfile,
        }),
      })
  )
  const client = mockAdminClient({
    ListMcpServers: () =>
      create(ListMcpServersResponseSchema, {
        servers: [
          serverOf({
            id: 'legacy',
            label: '旧档案服务',
            authMode: 'oauth',
            oauthClientProfile: 'unknown-profile',
          }),
          serverOf({
            id: 'key-mode',
            label: 'Key 模式服务',
            authMode: 'api_key',
            oauthClientProfile: 'opencode',
          }),
        ],
      }),
    UpdateMcpServer: update,
  })

  renderWithClient({ client, children: <McpPage /> })

  const legacyRow = (await screen.findByText('旧档案服务')).closest('tr')!
  await user.click(within(legacyRow).getByRole('button', { name: '编辑' }))
  expect(
    screen.getByRole('combobox', { name: 'OAuth 客户端档案' })
  ).toHaveTextContent('默认（AgentFacade）')
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'legacy', oauthClientProfile: 'default' })
    )
  )

  const keyRow = (await screen.findByText('Key 模式服务')).closest('tr')!
  await user.click(within(keyRow).getByRole('button', { name: '编辑' }))
  await user.click(screen.getByRole('button', { name: '保存' }))
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'key-mode', oauthClientProfile: 'opencode' })
    )
  )
})

it('操作列居中：表头、单元格与按钮容器都用共享操作列组件', async () => {
  const client = mockAdminClient({
    ListMcpServers: () =>
      create(ListMcpServersResponseSchema, { servers: [serverOf()] }),
  })
  renderWithClient({ client, children: <McpPage /> })
  expect(await screen.findByText('GitHub')).toBeInTheDocument()

  const actionHead = screen.getByRole('columnheader', { name: '操作' })
  expect(actionHead.className).toContain('text-center')
  expect(actionHead.className).not.toContain('text-right')
  expect(actionHead).toHaveAttribute('data-slot', 'table-action-head')

  const row = screen.getByText('GitHub').closest('tr')!
  const actionCell = within(row).getAllByRole('cell').at(-1)!
  expect(actionCell.className).toContain('text-center')
  expect(actionCell.className).not.toContain('text-right')
  expect(actionCell).toHaveAttribute('data-slot', 'table-action-cell')
  const container = actionCell.querySelector(':scope > div')
  expect(container?.className).toContain('justify-center')
  expect(container?.className).not.toContain('justify-end')
})
