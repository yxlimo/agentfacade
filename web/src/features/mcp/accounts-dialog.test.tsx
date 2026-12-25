import { create, type MessageInitShape } from '@bufbuild/protobuf'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AddAccountRequestSchema,
  AddAccountResponseSchema,
  AccountSchema,
  BeginLoginRequestSchema,
  BeginLoginResponseSchema,
  CredentialSchema,
  GetLoginStatusResponseSchema,
  DeleteAccountRequestSchema,
  DeleteAccountResponseSchema,
  ListAccountsResponseSchema,
  ListCredentialsResponseSchema,
  ListMcpServersResponseSchema,
  ListUpstreamsResponseSchema,
  LoginSessionSchema,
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

  it('空账号时新增第一个账号，新增后已有账号则不再显示新增表单，还能轮换与删除', async () => {
    const user = userEvent.setup()
    let accounts: Account[] = []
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
    // 还没有账号：新增表单在
    await user.type(screen.getByLabelText('账号别名'), '第一账号')
    await user.type(screen.getByLabelText('API Key'), 'sk-new-secret')
    await user.click(screen.getByRole('button', { name: '新增账号' }))

    await waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'github', alias: '第一账号' })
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
    expect(await screen.findByText('第一账号')).toBeInTheDocument()
    // 已有账号后：新增账号表单不再显示，只保留现有账号的管理入口
    await waitFor(() =>
      expect(screen.queryByLabelText('账号别名')).toBeNull()
    )
    expect(screen.queryByRole('button', { name: '新增账号' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '设置 第一账号 的 Key' }))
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

    await user.click(screen.getByRole('button', { name: '删除 第一账号' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(within(confirm).getByText('删除 第一账号？')).toBeInTheDocument()
    await user.click(within(confirm).getByRole('button', { name: '删除' }))
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'acc-2' }))
    )
    await waitFor(() => expect(screen.queryByText('第一账号')).not.toBeInTheDocument())
    // 删光后又是空账号：新增表单回来
    expect(await screen.findByLabelText('账号别名')).toBeInTheDocument()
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

  it('shows oauth sign-in states and starts a login on the login button', async () => {
    const user = userEvent.setup()
    const beginLogin = vi.fn(
      async (input: MessageInitShape<typeof BeginLoginRequestSchema>) =>
        create(BeginLoginResponseSchema, {
          ok: true,
          session: create(LoginSessionSchema, {
            loginId: 'login-1',
            upstreamId: input.upstreamId,
            accountId: input.accountId,
            status: 'pending',
            method: 'browser',
            authorizationUrl: 'https://auth.example.com/authorize',
          }),
        })
    )
    const addAccount = vi.fn(
      async (_input: MessageInitShape<typeof AddAccountRequestSchema>) =>
        create(AddAccountResponseSchema, { id: 'acc-new' })
    )
    const setKeys = vi.fn()
    const getLoginStatus = vi.fn(async () =>
      create(GetLoginStatusResponseSchema, {
        ok: true,
        session: create(LoginSessionSchema, {
          loginId: 'login-1',
          upstreamId: 'oauth-srv',
          accountId: 'acc-expired',
          status: 'pending',
          method: 'browser',
          authorizationUrl: 'https://auth.example.com/authorize',
        }),
      })
    )
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            create(McpServerSchema, {
              id: 'oauth-srv',
              label: 'OAuth MCP',
              url: 'https://mcp.example.com/mcp',
              authMode: 'oauth',
            }),
          ],
        }),
      ListAccounts: () =>
        create(ListAccountsResponseSchema, {
          accounts: [
            accountOf({ id: 'acc-ok', platform: 'oauth-srv', alias: '已登账号' }),
            accountOf({ id: 'acc-expired', platform: 'oauth-srv', alias: '过期账号' }),
            accountOf({ id: 'acc-none', platform: 'oauth-srv', alias: '未登账号' }),
            accountOf({ id: 'acc-missing', platform: 'oauth-srv', alias: '缺槽账号' }),
          ],
        }),
      ListCredentials: () =>
        create(ListCredentialsResponseSchema, {
          credentials: [
            create(CredentialSchema, {
              id: 'cred-1',
              accountId: 'acc-ok',
              upstreamId: 'oauth-srv',
              kind: 'session',
              status: 'usable',
            }),
            create(CredentialSchema, {
              id: 'cred-2',
              accountId: 'acc-expired',
              upstreamId: 'oauth-srv',
              kind: 'session',
              status: 'expired',
            }),
            create(CredentialSchema, {
              id: 'cred-3',
              accountId: 'acc-missing',
              upstreamId: 'oauth-srv',
              kind: 'session',
              status: 'missing',
            }),
          ],
        }),
      AddAccount: addAccount,
      SetProviderKeys: setKeys,
      BeginLogin: beginLogin,
      GetLoginStatus: getLoginStatus,
      ListUpstreams: () => create(ListUpstreamsResponseSchema, {}),
    })

    renderWithClient({ client, children: <McpPage /> })

    const row = (await screen.findByText('OAuth MCP')).closest('tr') as HTMLElement
    await user.click(within(row).getByRole('button', { name: '账号 OAuth MCP' }))

    expect(await screen.findByText('已登账号')).toBeInTheDocument()
    expect(within(screen.getByTestId('mcp-account-state-acc-ok')).getByText('已登录')).toBeInTheDocument()
    expect(within(screen.getByTestId('mcp-account-state-acc-expired')).getByText('已过期')).toBeInTheDocument()
    expect(within(screen.getByTestId('mcp-account-state-acc-none')).getByText('需要登录')).toBeInTheDocument()
    expect(within(screen.getByTestId('mcp-account-state-acc-missing')).getByText('需要登录')).toBeInTheDocument()
    // 已登录的账号不给登录按钮，其余三个各有一个
    expect(screen.queryByRole('button', { name: '登录 已登账号' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录 过期账号' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录 未登账号' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '登录 缺槽账号' })).toBeInTheDocument()
    // OAuth 模式没有 Key 入口
    expect(screen.queryByRole('button', { name: /设置 .* 的 Key/ })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()

    // 已有账号时不显示新增表单，也不写 Key
    expect(screen.queryByLabelText('账号别名')).toBeNull()
    expect(screen.queryByRole('button', { name: '新增账号' })).toBeNull()
    expect(setKeys).not.toHaveBeenCalled()
    // 点登录：以这个服务器 + 账号开一次登录，登录弹窗出现
    await user.click(screen.getByRole('button', { name: '登录 过期账号' }))
    await waitFor(() =>
      expect(beginLogin).toHaveBeenCalledWith(
        expect.objectContaining({ upstreamId: 'oauth-srv', accountId: 'acc-expired' })
      )
    )
    expect(await screen.findByRole('link')).toHaveAttribute(
      'href',
      'https://auth.example.com/authorize'
    )
    // 关掉登录弹窗再结束：开着的模态框被卸载会把 aria-hidden 留在页面上
    await user.keyboard('{Escape}')
  })
  it('oauth 空账号时仍可新增第一个账号', async () => {
    const user = userEvent.setup()
    let accounts: Account[] = []
    const addAccount = vi.fn(
      async (input: MessageInitShape<typeof AddAccountRequestSchema>) => {
        accounts = [
          ...accounts,
          accountOf({
            id: 'acc-new',
            platform: input.platform,
            alias: input.alias,
          }),
        ]
        return create(AddAccountResponseSchema, { id: 'acc-new' })
      }
    )
    const client = mockAdminClient({
      ListMcpServers: () =>
        create(ListMcpServersResponseSchema, {
          servers: [
            create(McpServerSchema, {
              id: 'oauth-srv',
              label: 'OAuth MCP',
              url: 'https://mcp.example.com/mcp',
              authMode: 'oauth',
            }),
          ],
        }),
      ListAccounts: () => create(ListAccountsResponseSchema, { accounts }),
      ListCredentials: () => create(ListCredentialsResponseSchema, {}),
      AddAccount: addAccount,
    })

    renderWithClient({ client, children: <McpPage /> })

    await user.click(
      await screen.findByRole('button', { name: '账号 OAuth MCP' })
    )

    await user.type(screen.getByLabelText('账号别名'), '新账号')
    await user.click(screen.getByRole('button', { name: '新增账号' }))
    await waitFor(() =>
      expect(addAccount).toHaveBeenCalledWith(
        expect.objectContaining({ platform: 'oauth-srv', alias: '新账号' })
      )
    )
    expect(await screen.findByText('新账号')).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.queryByLabelText('账号别名')).toBeNull()
    )
  })
})
