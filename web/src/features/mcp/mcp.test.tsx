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
    endpoint?: string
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

