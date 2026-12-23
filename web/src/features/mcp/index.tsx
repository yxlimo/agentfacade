import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MessageSquare, Pencil, Plus, Trash2, Users } from 'lucide-react'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableActionCell,
  TableActionHead,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { describeErrorText } from '@/lib/errors'
import { LoginDialog } from '@/features/login/login-dialog'
import { useAccountLogin } from '@/features/login/use-account-login'
import { UpstreamStateBadge } from '@/features/upstreams/state-badge'
import type { McpServer } from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  defaultOAuthClientProfile,
  normalizeOAuthClientProfile,
  useAddMcpServer,
  useDeleteMcpServer,
  useMcpServers,
  useUpdateMcpServer,
  type McpServerInput,
} from './api'
import { McpAccountsDialog } from './accounts-dialog'

type DialogState =
  | { mode: 'add' }
  | { mode: 'edit'; server: McpServer }
  | null

/**
 * MCP server management page: one row per configured MCP upstream target.
 * Account/key management stays on the existing account surface; this page
 * owns the target row and its gateway endpoint.
 */
export function McpPage() {
  const { t } = useTranslation()
  const servers = useMcpServers()
  const addServer = useAddMcpServer()
  const updateServer = useUpdateMcpServer()
  const deleteServer = useDeleteMcpServer()
  const [dialog, setDialog] = useState<DialogState>(null)
  const [accountsFor, setAccountsFor] = useState<McpServer | null>(null)
  // OAuth 登录是浏览器授权：弹窗挂在页面这一层，不嵌在账号弹窗里。
  const login = useAccountLogin()
  const loginTarget = login.target
  const startOAuthLogin = (server: McpServer, account: { id: string; alias: string }) => {
    setAccountsFor(null)
    login.start({
      upstreamId: server.id,
      id: account.id,
      label: account.alias || account.id,
    })
  }

  const openAdd = () => {
    addServer.reset()
    updateServer.reset()
    setDialog({ mode: 'add' })
  }
  const openEdit = (server: McpServer) => {
    addServer.reset()
    updateServer.reset()
    setDialog({ mode: 'edit', server })
  }
  const closeDialog = () => {
    setDialog(null)
  }

  if (servers.isPending) {
    return <LoadingState />
  }
  if (servers.isError) {
    return (
      <ErrorState error={servers.error} onRetry={() => servers.refetch()} />
    )
  }

  const rows = servers.data?.servers ?? []
  const pending = addServer.isPending || updateServer.isPending
  const error = addServer.error ?? updateServer.error
  const authLabel = (mode: string) => {
    if (mode === 'oauth') return t('mcp.authOAuth')
    if (mode === 'api_key') return t('mcp.authApiKey')
    return mode
  }
  const submit = (input: McpServerInput) => {
    if (dialog?.mode === 'edit') {
      const server = dialog.server
      const next: McpServerInput = server.builtin
        ? {
            id: server.id,
            label: input.label,
            url: server.url,
            authMode: server.authMode,
            ...(input.id !== server.id ? { newId: input.id } : {}),
            oauthClientProfile: input.oauthClientProfile ?? server.oauthClientProfile ?? defaultOAuthClientProfile,
          }
        : input
      updateServer.mutate(next, { onSuccess: closeDialog })
      return
    }
    addServer.mutate(input, { onSuccess: closeDialog })
  }

  return (
    <PageShell
      title={t('mcp.title')}
      actions={
        <div className='flex items-center gap-2'>
          <Button onClick={openAdd}>
            <Plus />
            {t('mcp.addButton')}
          </Button>
          <Button asChild variant='outline' size='icon'>
            <a
              href={`${import.meta.env.BASE_URL}chat?prompt=${encodeURIComponent('帮我新增一个MCP：')}`}
              aria-label={t('chat.openChat')}
              title={t('chat.openChat')}
            >
              <MessageSquare />
            </a>
          </Button>
        </div>
      }
    >
      <Card>
        <CardContent className='px-0'>
          <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('mcp.headerServer')}</TableHead>
                  <TableHead>{t('mcp.headerUrl')}</TableHead>
                  <TableHead>{t('mcp.headerAuthMode')}</TableHead>
                  <TableHead>{t('upstreams.headerState')}</TableHead>
                  <TableHead>{t('mcp.headerEndpoint')}</TableHead>
                  <TableActionHead>{t('mcp.headerActions')}</TableActionHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6}>
                      <EmptyState title={t('mcp.empty')} />
                    </TableCell>
                  </TableRow>
                ) : null}
                {rows.map((server) => (
                  <TableRow key={server.id}>
                    <TableCell className='whitespace-normal'>
                      <div className='grid gap-0.5'>
                        <span className='flex items-center gap-1.5 font-medium'>
                          {server.label || server.id}
                          {server.builtin ? (
                            <Badge variant='outline'>{t('mcp.builtinBadge')}</Badge>
                          ) : null}
                        </span>
                        <span className='font-mono text-xs break-all text-muted-foreground'>
                          {server.id}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className='whitespace-normal break-all'>
                      {server.url}
                    </TableCell>
                    <TableCell>{authLabel(server.authMode)}</TableCell>
                    <TableCell>
                      <UpstreamStateBadge state={server.state} />
                    </TableCell>
                    <TableCell className='font-mono text-xs break-all'>
                      {server.endpoint || `/mcp/${server.id}`}
                    </TableCell>
                    <TableActionCell>
                      <div className='flex items-center justify-center gap-1'>
                        <Button
                          type='button'
                          size='sm'
                          variant='ghost'
                          aria-label={`${t('mcp.accountsButton')} ${server.label || server.id}`}
                          onClick={() => setAccountsFor(server)}
                        >
                          <Users />
                          {t('mcp.accountsButton')}
                        </Button>
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          aria-label={t('mcp.edit')}
                          title={t('mcp.edit')}
                          onClick={() => openEdit(server)}
                        >
                          <Pencil />
                        </Button>
                        <Button
                          size='icon-sm'
                          variant='ghost'
                          aria-label={t('mcp.delete')}
                          title={
                            server.builtin
                              ? t('mcp.builtinUndeletable')
                              : t('mcp.delete')
                          }
                          disabled={deleteServer.isPending || server.builtin}
                          onClick={() =>
                            deleteServer.mutate({ id: server.id })
                          }
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </TableActionCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
        </CardContent>
      </Card>

      <McpServerDialog
        dialog={dialog}
        pending={pending}
        error={error}
        onOpenChange={(open) => {
          if (!open) closeDialog()
        }}
        onSubmit={submit}
      />
      <McpAccountsDialog
        server={accountsFor ?? undefined}
        open={accountsFor !== null}
        onOpenChange={(open) => {
          if (!open) setAccountsFor(null)
        }}
        onLogin={(account) => {
          if (!accountsFor) return
          startOAuthLogin(accountsFor, account)
        }}
      />
      <LoginDialog
        open={loginTarget !== null || login.loginId !== ''}
        loginId={login.loginId}
        upstreamId={loginTarget?.upstreamId}
        accountId={loginTarget?.accountId}
        accountLabel={loginTarget?.label}
        onOpenChange={(open) => {
          if (open) return
          login.close()
        }}
        onRestart={
          loginTarget
            ? () =>
                login.start({
                  upstreamId: loginTarget.upstreamId,
                  id: loginTarget.accountId,
                  label: loginTarget.label,
                })
            : undefined
        }
      />
    </PageShell>
  )
}

type Draft = {
  id: string
  label: string
  url: string
  authMode: string
  oauthClientProfile: string
}

const emptyDraft: Draft = {
  id: '',
  label: '',
  url: '',
  authMode: 'api_key',
  oauthClientProfile: defaultOAuthClientProfile,
}

function draftOf(server: McpServer | undefined): Draft {
  if (!server) return { ...emptyDraft }
  return {
    id: server.id,
    label: server.label,
    url: server.url,
    authMode: server.authMode || 'api_key',
    oauthClientProfile: normalizeOAuthClientProfile(
      server.oauthClientProfile
    ),
  }
}

function McpServerDialog({
  dialog,
  pending,
  error,
  onOpenChange,
  onSubmit,
}: {
  dialog: DialogState
  pending: boolean
  error: unknown
  onOpenChange: (open: boolean) => void
  onSubmit: (input: McpServerInput) => void
}) {
  const { t } = useTranslation()
  const editing = dialog?.mode === 'edit'
  const server = editing ? dialog.server : undefined
  const [draft, setDraft] = useState<Draft>(() => draftOf(server))

  useEffect(() => {
    if (dialog) {
      setDraft(draftOf(server))
    }
    // Refresh the draft when the dialog target changes (add <-> edit or
    // another server); keeping stale values would submit the wrong row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialog, server?.id])

  const patch = (part: Partial<Draft>) =>
    setDraft((prev) => ({ ...prev, ...part }))

  return (
    <Dialog open={dialog !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {editing ? t('mcp.editTitle') : t('mcp.addTitle')}
          </DialogTitle>
          <DialogDescription>
            {editing
              ? t(server?.builtin ? 'mcp.builtinEditHint' : 'mcp.editHint')
              : t('mcp.addHint')}
          </DialogDescription>
        </DialogHeader>
        <form
          className='grid gap-4'
          onSubmit={(event) => {
            event.preventDefault()
            onSubmit({
              id: draft.id.trim(),
              label: draft.label.trim(),
              url: draft.url.trim(),
              authMode: draft.authMode,
              oauthClientProfile: draft.oauthClientProfile.trim() || defaultOAuthClientProfile,
            })
          }}
        >
          <div className='grid gap-2'>
            <Label htmlFor='mcp-server-id'>{t('mcp.idLabel')}</Label>
            <Input
              id='mcp-server-id'
              value={draft.id}
              readOnly={editing && !server?.builtin}
              placeholder={t('mcp.idPlaceholder')}
              onChange={(event) => patch({ id: event.target.value })}
              aria-describedby={
                editing && server?.builtin ? 'mcp-server-id-hint' : undefined
              }
            />
            {editing && server?.builtin ? (
              <p
                id='mcp-server-id-hint'
                className='text-xs text-muted-foreground'
              >
                {t('mcp.renameHint')}
              </p>
            ) : null}
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='mcp-server-label'>{t('mcp.labelLabel')}</Label>
            <Input
              id='mcp-server-label'
              value={draft.label}
              placeholder={t('mcp.labelPlaceholder')}
              onChange={(event) => patch({ label: event.target.value })}
            />
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='mcp-server-url'>{t('mcp.urlLabel')}</Label>
            <Input
              id='mcp-server-url'
              disabled={Boolean(editing && server?.builtin)}
              value={draft.url}
              placeholder={t('mcp.urlPlaceholder')}
              onChange={(event) => patch({ url: event.target.value })}
            />
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='mcp-server-auth'>{t('mcp.authModeLabel')}</Label>
            <Select
              disabled={Boolean(editing && server?.builtin)}
              value={draft.authMode}
              onValueChange={(value) => patch({ authMode: value })}
            >
              <SelectTrigger id='mcp-server-auth' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value='api_key'>{t('mcp.authApiKey')}</SelectItem>
                <SelectItem value='oauth'>{t('mcp.authOAuth')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {draft.authMode === 'oauth' ? (
            <div className='grid gap-2'>
              <Label htmlFor='mcp-server-oauth-client-profile'>
                {t('mcp.oauthClientProfileLabel')}
              </Label>
              <Select
                value={draft.oauthClientProfile}
                onValueChange={(value) => patch({ oauthClientProfile: value })}
              >
                <SelectTrigger
                  id='mcp-server-oauth-client-profile'
                  className='w-full'
                  aria-describedby='mcp-server-oauth-client-profile-hint'
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value='default'>
                    {t('mcp.oauthClientProfileDefault')}
                  </SelectItem>
                  <SelectItem value='opencode'>opencode</SelectItem>
                  <SelectItem value='claude-code'>Claude Code</SelectItem>
                </SelectContent>
              </Select>
              <p
                id='mcp-server-oauth-client-profile-hint'
                className='text-xs text-muted-foreground'
              >
                {t('mcp.oauthClientProfileHint')}
              </p>
            </div>
          ) : null}
          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {describeErrorText(error, t)}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type='button'
              variant='outline'
              onClick={() => onOpenChange(false)}
            >
              {t('mcp.cancel')}
            </Button>
            <Button type='submit' disabled={pending}>
              {t('mcp.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
