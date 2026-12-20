import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AddAccountRequestSchema,
  AddAccountResponseSchema,
  AccountSchema,
  DeleteAccountRequestSchema,
  DeleteAccountResponseSchema,
  ListAccountsResponseSchema,
  ListMcpServersResponseSchema,
  McpServerSchema,
  SetProviderKeysRequestSchema,
  SetProviderKeysResponseSchema,
  type Account,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { McpPage } from '@/features/mcp'
import i18n from '@/lib/i18n'
import { mockAdminClient } from '@/test/mock-transport'
import { renderWithClient } from '@/test/render'

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }))

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: toastSuccess }),
  Toaster: () => null,
}))

function accountOf(overrides: { id: string; platform?: string; alias?: string }): Account {
  return create(AccountSchema, {
    platform: 'github',
    alias: '工作账号',
    status: 'usable',
    enabled: true,
    credentialCount: 1,
    ...overrides,
  })
}

describe('MCP accounts dialog', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    toastSuccess.mockClear()
  })

  it('adds, rotates and deletes accounts through the existing account RPCs', async () => {
    const user = userEvent.setup()
    let accounts: Account[] = [accountOf({ id: 'acc-1', alias: '工作账号' })]
    const add = vi.fn(
      async (input: MessageInitShape<typeof AddAccountRequestSchema>) => {
        const row = accountOf({
          id: 'acc-2',
          platform: input.platform,
          alias: input.alias,
        })
        accounts = [...accounts, row]
        return create(AddAccountResponseSchema, { id: row.id })
      }
    )
    const setKeys = vi.fn(
      async (_input: MessageInitShape<typeof SetProviderKeysRequestSchema>) =>
        create(SetProviderKeysResponseSchema, { count: 1 })
    )
    const remove = vi.fn(
      async (input: MessageInitShape<typeof DeleteAccountRequestSchema>) => {
        accounts = accounts.filter((account) => account.id !== input.id)
        return create(DeleteAccountResponseSchema, { ok: true })
      }
    )
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            create(McpServerSchema, {
              id: 'github',
              label: 'GitHub',
              url: 'https://mcp.example.com/mcp',
              authMode: 'api_key',
              endpoint: '/mcp/github',
            }),
          ],
        }),
      ListAccounts: () => create(ListAccountsResponseSchema, { accounts }),
      AddAccount: add,
      SetProviderKeys: setKeys,
      DeleteAccount: remove,
    })

    renderWithClient({ client, children: <McpPage /> })

    const githubRow = (await screen.findByText('GitHub')).closest('tr') as HTMLElement
    expect(within(githubRow).getByRole('button', { name: '账号 GitHub' })).toBeInTheDocument()
    await user.click(within(githubRow).getByRole('button', { name: '账号 GitHub' }))

    expect(await screen.findByRole('heading', { name: 'MCP 账号' })).toBeInTheDocument()
    expect(await screen.findByText('工作账号')).toBeInTheDocument()

    await user.type(screen.getByLabelText('账号别名'), '备用')
    await user.type(screen.getByLabelText('API Key'), 'sk-new-secret')
    await user.click(screen.getByRole('button', { name: '新增账号' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'github', alias: '备用' })
      )
    )
    await waitFor(() =>
      expect(setKeys).toHaveBeenCalledWith(
        expect.objectContaining({
          upstreamId: 'acc-2',
          keys: ['sk-new-secret'],
        })
      )
    )
    expect(await screen.findByText('备用')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '设置 备用 的 Key' }))
    const keyDialog = await screen.findByRole('dialog', { name: 'MCP 账号凭据' })
    await user.type(within(keyDialog).getByLabelText('API Key'), 'sk-rotated')
    await user.click(within(keyDialog).getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(setKeys).toHaveBeenCalledWith(
        expect.objectContaining({
          upstreamId: 'acc-2',
          keys: ['sk-rotated'],
        })
      )
    )

    await user.click(screen.getByRole('button', { name: '删除 备用' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('删除 备用？')).toBeInTheDocument()
    await user.click(within(confirm).getByRole('button', { name: '删除' }))

    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'acc-2' }))
    )
    await waitFor(() => expect(screen.queryByText('备用')).not.toBeInTheDocument())
  })

  it('shows only accounts whose platform is the MCP server id', async () => {
    const user = userEvent.setup()
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            create(McpServerSchema, {
              id: 'github',
              label: 'GitHub',
              url: 'https://mcp.example.com/mcp',
              authMode: 'api_key',
            }),
          ],
        }),
      ListAccounts: () =>
        create(ListAccountsResponseSchema, {
          accounts: [
            accountOf({ id: 'github-acc', alias: 'GitHub 账号' }),
            accountOf({ id: 'other-acc', platform: 'other', alias: '别的平台' }),
          ],
        }),
    })

    renderWithClient({ client, children: <McpPage /> })

    const githubRow = (await screen.findByText('GitHub')).closest('tr') as HTMLElement
    await user.click(within(githubRow).getByRole('button', { name: '账号 GitHub' }))

    expect(await screen.findByText('GitHub 账号')).toBeInTheDocument()
    expect(screen.queryByText('别的平台')).not.toBeInTheDocument()
  })
})
