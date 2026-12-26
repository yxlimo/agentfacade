import { useEffect, useMemo, useState } from 'react'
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
import { abbreviateSessionId, sessionTitleLabel } from '@/lib/session-label'
import {
  CACHE_KEEP_DEFAULT_PAGE_SIZE,
  useCacheKeepSessions,
  useSaveCacheKeepSessions,
  type CacheKeepSession,
  type CacheKeepTimestamp,
} from './api'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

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
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(CACHE_KEEP_DEFAULT_PAGE_SIZE)
  const offset = (page - 1) * pageSize
  const query = useCacheKeepSessions({ limit: pageSize, offset })
  const sessions = useMemo(() => query.data?.sessions ?? [], [query.data])
  const total = query.data?.total ?? sessions.length
  const serverKeptIds = useMemo(
    () =>
      query.data?.keptSessionIds ??
      sessions.filter((s) => s.kept).map((s) => s.sessionId),
    [query.data, sessions]
  )
  // 草稿是完整保持集合：跨页勾选不丢，保存交全量 keptSessionIds ∪ 改动。
  const [draft, setDraft] = useState<string[] | null>(null)
  const save = useSaveCacheKeepSessions(
    { limit: pageSize, offset },
    () => setDraft(null)
  )

  const selectedIds = draft ?? serverKeptIds
  const selected = useMemo(() => new Set(selectedIds), [selectedIds])
  const dirty = !sameIdSet(selectedIds, serverKeptIds)

  useEffect(() => {
    if (!query.isPending && !query.isError && page > 1 && sessions.length === 0) {
      setPage(1)
    }
  }, [query.isPending, query.isError, page, sessions.length])

  const toggle = (sessionId: string, checked: boolean) => {
    const next = new Set(selected)
    if (checked) {
      next.add(sessionId)
    } else {
      next.delete(sessionId)
    }
    // 按服务端保持集合的顺序交，新增的排在后面，请求体稳定可预期。
    const ordered = serverKeptIds.filter((id) => next.has(id))
    for (const id of next) {
      if (!serverKeptIds.includes(id)) ordered.push(id)
    }
    setDraft(ordered)
  }

  const handleSave = () => {
    if (!dirty || save.isPending) return
    save.mutate(selectedIds)
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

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
      ) : total === 0 ? (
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
            <div className='flex flex-wrap items-center justify-between gap-2 pt-2 text-sm'>
              <div className='flex items-center gap-2'>
                <Select
                  value={`${pageSize}`}
                  onValueChange={(value) => {
                    setPageSize(Number(value))
                    setPage(1)
                  }}
                >
                  <SelectTrigger
                    className='h-8 w-17.5'
                    aria-label={t('cacheKeep.pageSize')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent side='top'>
                    {[20, 50, 100].map((size) => (
                      <SelectItem key={size} value={`${size}`}>
                        {size}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className='hidden sm:block'>
                  {t('cacheKeep.pageSize')}
                </span>
              </div>
              <div className='flex items-center gap-2'>
                <span className='whitespace-nowrap text-sm font-medium'>
                  {t('table.pageInfo', { current: page, total: totalPages })}
                </span>
                <Button
                  variant='outline'
                  size='sm'
                  disabled={page <= 1 || query.isPending}
                  onClick={() => setPage((current) => Math.max(1, current - 1))}
                >
                  {t('cacheKeep.prevPage')}
                </Button>
                <Button
                  variant='outline'
                  size='sm'
                  disabled={page >= totalPages || query.isPending}
                  onClick={() =>
                    setPage((current) => Math.min(totalPages, current + 1))
                  }
                >
                  {t('cacheKeep.nextPage')}
                </Button>
              </div>
            </div>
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
  const title = sessionTitleLabel(
    session.sessionId,
    session.title,
    t('cacheKeep.untitled')
  )
  const hasName = Boolean(session.title.trim()) && session.title.trim() !== session.sessionId.trim()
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
          {hasName ? (
            <span className='font-mono text-xs text-muted-foreground'>
              {abbreviateSessionId(session.sessionId)}
            </span>
          ) : null}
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
