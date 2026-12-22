import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDateTime } from '@/lib/format'
import {
  useCacheKeepSessions,
  useSaveCacheKeepSessions,
  type CacheKeepSession,
  type CacheKeepTimestamp,
} from './api'

/** 后端时刻可能是 ISO 字符串也可能是毫秒数：能解析成时刻就格式化，解析不了原样给。 */
function formatTime(value: CacheKeepTimestamp): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'number') return formatDateTime(value)
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? formatDateTime(parsed) : value
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const rest = new Set(b)
  return a.every((id) => rest.delete(id))
}

export function CacheKeepPage() {
  const { t } = useTranslation()
  const query = useCacheKeepSessions()
  const sessions = useMemo(() => query.data?.sessions ?? [], [query.data])
  const serverKeptIds = useMemo(
    () => sessions.filter((s) => s.kept).map((s) => s.sessionId),
    [sessions]
  )
  // 草稿为 null 表示没动过：勾选状态直接读服务端那份， refetch 后也跟着走。
  const [draft, setDraft] = useState<string[] | null>(null)
  const save = useSaveCacheKeepSessions(() => setDraft(null))

  const selectedIds = draft ?? serverKeptIds
  const selected = useMemo(() => new Set(selectedIds), [selectedIds])
  const dirty = !sameIdSet(selectedIds, serverKeptIds)

  const toggle = (sessionId: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) {
      next.add(sessionId)
    } else {
      next.delete(sessionId)
    }
    // 按服务端列表的顺序交，请求体稳定可预期。
    setDraft(sessions.filter((s) => next.has(s.sessionId)).map((s) => s.sessionId))
  }

  const handleSave = () => {
    if (!dirty || save.isPending) return
    save.mutate(selectedIds)
  }

  return (
    <PageShell
      title={t('cacheKeep.title')}
      description={t('cacheKeep.description')}
      actions={
        <>
          <Button
            variant='outline'
            size='sm'
            disabled={!dirty || save.isPending}
            onClick={() => setDraft(null)}
          >
            {t('cacheKeep.discard')}
          </Button>
          <Button
            size='sm'
            disabled={!dirty || save.isPending}
            onClick={handleSave}
          >
            {save.isPending ? t('cacheKeep.saving') : t('cacheKeep.save')}
          </Button>
        </>
      }
    >
      {query.isPending ? (
        <LoadingState label={t('cacheKeep.loading')} />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : sessions.length === 0 ? (
        <EmptyState
          title={t('cacheKeep.empty')}
          description={t('cacheKeep.emptyHint')}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className='text-base'>{t('cacheKeep.title')}</CardTitle>
            <CardDescription>
              {dirty
                ? t('cacheKeep.unsaved')
                : t('cacheKeep.description')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>
                    <span className='sr-only'>
                      {t('cacheKeep.headerKeep')}
                    </span>
                  </TableHead>
                  <TableHead>{t('cacheKeep.headerSession')}</TableHead>
                  <TableHead>{t('cacheKeep.headerModel')}</TableHead>
                  <TableHead>{t('cacheKeep.headerUpdatedAt')}</TableHead>
                  <TableHead>{t('cacheKeep.headerState')}</TableHead>
                  <TableHead>{t('cacheKeep.headerHeartbeat')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sessions.map((session) => (
                  <CacheKeepRow
                    key={session.sessionId}
                    session={session}
                    checked={selected.has(session.sessionId)}
                    pendingChange={
                      selected.has(session.sessionId) !== session.kept
                    }
                    onToggle={(checked) =>
                      toggle(session.sessionId, checked)
                    }
                  />
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </PageShell>
  )
}

function CacheKeepRow({
  session,
  checked,
  pendingChange,
  onToggle,
}: {
  session: CacheKeepSession
  checked: boolean
  pendingChange: boolean
  onToggle: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  const title = session.title.trim() || t('cacheKeep.untitled')
  return (
    <TableRow>
      <TableCell>
        <Checkbox
          aria-label={t('cacheKeep.keepAria', { title })}
          checked={checked}
          onCheckedChange={(value) => onToggle(value === true)}
        />
      </TableCell>
      <TableCell>
        <div className='grid gap-0.5'>
          <span className='font-medium'>{title}</span>
          <span className='font-mono text-xs text-muted-foreground'>
            {session.sessionId}
          </span>
        </div>
      </TableCell>
      <TableCell>{session.model || '—'}</TableCell>
      <TableCell>{formatTime(session.updatedAt)}</TableCell>
      <TableCell>
        <div className='flex items-center gap-2'>
          {session.kept ? (
            <Badge>{t('cacheKeep.kept')}</Badge>
          ) : (
            <Badge variant='outline'>{t('cacheKeep.notKept')}</Badge>
          )}
          {pendingChange ? (
            <Badge variant='secondary'>{t('cacheKeep.pending')}</Badge>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        {session.kept ? (
          <div className='grid gap-0.5 text-sm'>
            <span>
              {t('cacheKeep.lastHeartbeat', {
                time: formatTime(session.lastHeartbeatAt),
              })}
            </span>
            <span className='text-muted-foreground'>
              {t('cacheKeep.nextHeartbeat', {
                time: formatTime(session.nextHeartbeatAt),
              })}
            </span>
            {session.lastError ? (
              <span className='text-destructive'>{session.lastError}</span>
            ) : null}
          </div>
        ) : (
          <span className='text-muted-foreground'>
            {t('cacheKeep.noHeartbeat')}
          </span>
        )}
      </TableCell>
    </TableRow>
  )
}
