import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, LogIn, Plus, Trash2, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { Account, McpServer } from '@/gen/agentfacade/admin/v1/admin_pb'
import { useCreateAccountWithKeys, useSetProviderKeys } from '@/features/accounts/api'
import { ProviderKeysDialog } from '@/features/accounts/provider-keys-dialog'
import type { ProviderKeyLayout } from '@/features/accounts/provider-key-fields'
import { accountDisplayName } from '@/features/upstreams/account-name'
import { useAddAccount, useDeleteAccount } from '@/features/upstreams/api'
import { describeErrorText } from '@/lib/errors'
import { useAllCredentials } from '@/features/accounts/api'
import { useMcpAccounts } from './api'

/**
 * MCP accounts are ordinary provider rows whose platform is the MCP server id.
 * In api_key mode the proxy picks the first enabled account with a key, so this
 * dialog owns adding rows, writing the inference key, and removing accounts.
 * In oauth mode the credential is a login session owned by the auth plugin: the
 * dialog shows each account's sign-in state and hands the login itself to the
 * page-level LoginDialog (a browser flow cannot run inside this dialog).
 */
export function McpAccountsDialog({
  server,
  open,
  onOpenChange,
  onLogin,
}: {
  server: McpServer | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 点「登录」：交给页面开一次账号登录（OAuth 模式才用）。 */
  onLogin: (account: Account) => void
}) {
  const { t } = useTranslation()
  const oauth = server?.authMode === 'oauth'
  const accounts = useMcpAccounts(open && server !== undefined)
  // 会话凭据列表：OAuth 账号的登录态只看这个（kind=session 的可用凭据 =
  // 已登录），与 api_key 有无解耦。插件登录会把凭据写成 session。
  const allCredentials = useAllCredentials()
  const create = useCreateAccountWithKeys()
  // OAuth 账号先只建行，凭据由登录写出：带 Key 的建法会写一份用不上的 key
  // 凭据。
  const createAliasOnly = useAddAccount()
  const deleteAccount = useDeleteAccount()
  const setKeys = useSetProviderKeys()
  const [alias, setAlias] = useState('')
  const [key, setKey] = useState('')
  const [keyTarget, setKeyTarget] = useState<Account | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Account | null>(null)

  useEffect(() => {
    if (!open) {
      setAlias('')
      setKey('')
      setKeyTarget(null)
      setDeleteTarget(null)
    }
  }, [open])

  const rows = (accounts.data?.accounts ?? []).filter(
    (account) => account.platform === server?.id
  )
  // OAuth 账号的三态：有可用会话 = 已登录；有会话但不可用 = 已过期；
  // 没会话 = 需要登录。凭据列表还没到时退回账号状态，免得一开弹窗全闪成
  // 未登录。服务端会给从未登录的账号写一条 status=missing 的 session 占位行，
  // 那是没有会话而不是过期。
  const signInStateOf = (account: Account): 'loggedIn' | 'expired' | 'loginRequired' => {
    const session = (allCredentials.data?.credentials ?? []).find(
      (credential) => credential.accountId === account.id && credential.kind === 'session'
    )
    if (session && session.status !== 'missing') {
      return session.status === 'usable' ? 'loggedIn' : 'expired'
    }
    if (!allCredentials.data) return account.status === 'usable' ? 'loggedIn' : 'loginRequired'
    return 'loginRequired'
  }
  const signInLabel = (account: Account) => {
    switch (signInStateOf(account)) {
      case 'loggedIn':
        return t('mcp.accountLoggedIn')
      case 'expired':
        return t('mcp.accountExpired')
      default:
        return t('mcp.accountLoginRequired')
    }
  }
  const layout: ProviderKeyLayout = {
    title: t('mcp.accountKeysTitle'),
    fields: [
      {
        id: 'mcp-account-key',
        label: t('mcp.accountKeyLabel'),
        hint: t('mcp.accountKeyHint'),
        placeholder: t('mcp.accountKeyPlaceholder'),
      },
    ],
  }

  const addAccount = () => {
    if (!server) return
    if (oauth) {
      createAliasOnly.mutate(
        { platform: server.id, alias: alias.trim() },
        { onSuccess: () => setAlias('') }
      )
      return
    }
    create.mutate(
      {
        platform: server.id,
        alias: alias.trim(),
        keys: [key.trim()],
      },
      {
        onSuccess: () => {
          setAlias('')
          setKey('')
        },
      }
    )
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className='sm:max-w-lg'>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2'>
              <Users className='size-4' />
              {t('mcp.accountsTitle')}
            </DialogTitle>
            <DialogDescription>
              {oauth
                ? t('mcp.accountsOAuthDescription', {
                    server: server?.label || server?.id || '',
                  })
                : t('mcp.accountsDescription', {
                    server: server?.label || server?.id || '',
                  })}
            </DialogDescription>
          </DialogHeader>

          <div className='grid gap-3'>
            {rows.length === 0 ? (
              <p className='text-sm text-muted-foreground'>{t('mcp.accountsEmpty')}</p>
            ) : (
              <ul className='grid gap-2' aria-label={t('mcp.accountsListLabel')}>
                {rows.map((account) => (
                  <li
                    key={account.id}
                    className='flex items-center justify-between gap-3 rounded-md border px-3 py-2'
                  >
                    <span className='flex min-w-0 items-center gap-2'>
                      <span className='truncate text-sm font-medium'>
                        {accountDisplayName(account, t)}
                      </span>
                      {oauth ? (
                        <span
                          className='shrink-0 text-xs text-muted-foreground'
                          data-testid={`mcp-account-state-${account.id}`}
                        >
                          {signInLabel(account)}
                        </span>
                      ) : null}
                    </span>
                    <div className='flex shrink-0 items-center gap-1'>
                      {oauth && signInStateOf(account) !== 'loggedIn' ? (
                        <Button
                          type='button'
                          size='sm'
                          variant='outline'
                          aria-label={t('mcp.accountLoginFor', {
                            name: accountDisplayName(account, t),
                          })}
                          onClick={() => onLogin(account)}
                        >
                          <LogIn />
                          {t('mcp.accountLogin')}
                        </Button>
                      ) : null}
                      {oauth ? null : (
                        <Button
                          type='button'
                          size='sm'
                          variant='ghost'
                          aria-label={t('mcp.accountSetKeyFor', {
                            name: accountDisplayName(account, t),
                          })}
                          onClick={() => {
                            setKeys.reset()
                            setKeyTarget(account)
                          }}
                        >
                          <KeyRound />
                          {t('mcp.accountSetKey')}
                        </Button>
                      )}
                      <Button
                        type='button'
                        size='icon-sm'
                        variant='ghost'
                        aria-label={t('mcp.accountDeleteFor', {
                          name: accountDisplayName(account, t),
                        })}
                        title={t('mcp.accountDelete')}
                        onClick={() => {
                          deleteAccount.reset()
                          setDeleteTarget(account)
                        }}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {/* 已有账号时不再新增：MCP 暂只用一个账号；删光后表单回来。后端多账号口子保留，前端不放开入口。 */}
            {rows.length === 0 ? (
            <div className='grid gap-3 rounded-md border p-3'>
              <p className='text-sm font-medium'>{t('mcp.accountAddTitle')}</p>
              <div className='grid gap-2'>
                <Label htmlFor='mcp-account-alias'>{t('mcp.accountAliasLabel')}</Label>
                <Input
                  id='mcp-account-alias'
                  value={alias}
                  placeholder={t('mcp.accountAliasPlaceholder')}
                  onChange={(event) => setAlias(event.target.value)}
                />
              </div>
              {oauth ? (
                <p className='text-xs text-muted-foreground'>{t('mcp.accountAddOAuthHint')}</p>
              ) : (
                <div className='grid gap-2'>
                  <Label htmlFor='mcp-account-new-key'>{t('mcp.accountKeyLabel')}</Label>
                  <Input
                    id='mcp-account-new-key'
                    type='password'
                    value={key}
                    placeholder={t('mcp.accountKeyPlaceholder')}
                    onChange={(event) => setKey(event.target.value)}
                  />
                  <p className='text-xs text-muted-foreground'>{t('mcp.accountKeyHint')}</p>
                </div>
              )}
              {create.error ?? createAliasOnly.error ? (
                <p role='alert' className='text-sm text-destructive'>
                  {describeErrorText(create.error ?? createAliasOnly.error, t)}
                </p>
              ) : null}
              <div className='flex justify-end'>
                <Button
                  type='button'
                  size='sm'
                  disabled={
                    create.isPending ||
                    createAliasOnly.isPending ||
                    !server ||
                    (oauth ? alias.trim() === '' : key.trim() === '')
                  }
                  onClick={addAccount}
                >
                  <Plus />
                  {t('mcp.accountAdd')}
                </Button>
              </div>
            </div>
            ) : null}
          </div>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>
              {t('mcp.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ProviderKeysDialog
        open={keyTarget !== null}
        onOpenChange={(next) => {
          if (!next) setKeyTarget(null)
        }}
        layout={layout}
        pending={setKeys.isPending}
        onSubmit={(keys) => {
          if (!keyTarget) return
          setKeys.mutate(
            { accountId: keyTarget.id, keys },
            { onSuccess: () => setKeyTarget(null) }
          )
        }}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('mcp.accountDeleteTitle', {
                name: deleteTarget ? accountDisplayName(deleteTarget, t) : '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('mcp.accountDeleteDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteAccount.isPending}>
              {t('mcp.cancel')}
            </AlertDialogCancel>
            <Button
              type='button'
              variant='destructive'
              disabled={deleteAccount.isPending}
              onClick={() => {
                if (!deleteTarget) return
                deleteAccount.mutate(
                  { id: deleteTarget.id },
                  { onSuccess: () => setDeleteTarget(null) }
                )
              }}
            >
              {t('mcp.accountDelete')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
