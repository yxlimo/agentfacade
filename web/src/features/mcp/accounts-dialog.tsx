import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Plus, Trash2, Users } from 'lucide-react'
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
import { useDeleteAccount } from '@/features/upstreams/api'
import { describeErrorText } from '@/lib/errors'
import { useMcpAccounts } from './api'

/**
 * MCP accounts are ordinary provider rows whose platform is the MCP server id.
 * The proxy picks the first enabled account with a key, so this dialog owns
 * adding rows, writing the inference key, and removing accounts.
 */
export function McpAccountsDialog({
  server,
  open,
  onOpenChange,
}: {
  server: McpServer | undefined
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const accounts = useMcpAccounts(open && server !== undefined)
  const create = useCreateAccountWithKeys()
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
              {t('mcp.accountsDescription', {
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
                    <span className='truncate text-sm font-medium'>
                      {accountDisplayName(account, t)}
                    </span>
                    <div className='flex items-center gap-1'>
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
              {create.error ? (
                <p role='alert' className='text-sm text-destructive'>
                  {describeErrorText(create.error, t)}
                </p>
              ) : null}
              <div className='flex justify-end'>
                <Button
                  type='button'
                  size='sm'
                  disabled={create.isPending || key.trim() === '' || !server}
                  onClick={addAccount}
                >
                  <Plus />
                  {t('mcp.accountAdd')}
                </Button>
              </div>
            </div>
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
