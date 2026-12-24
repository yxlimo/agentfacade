import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Activity, Boxes, Clock, Layers } from 'lucide-react'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { useMcpServers } from '@/features/mcp/api'
import { useSystemStatus, useUsageSummary } from '@/features/overview/api'
import { useWebToolProviders } from '@/features/quota-plugins/web-tool-providers'
import { useUpstreams } from '@/features/upstreams/api'
import { formatCompact, formatCount, formatUptime } from '@/lib/format'

type CountQuery = {
  isPending: boolean
  isError: boolean
  error: unknown
  refetch: () => void
}

function StatCell({
  label,
  value,
  query,
}: {
  label: string
  value: number
  query: CountQuery
}) {
  return (
    <div className='rounded-lg border p-3'>
      <p className='text-sm text-muted-foreground'>{label}</p>
      {query.isPending ? (
        <p className='text-2xl font-semibold'>…</p>
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <p className='text-2xl font-semibold'>{value}</p>
      )}
    </div>
  )
}

export function OverviewPage() {
  const { t } = useTranslation()
  const status = useSystemStatus()
  const usage = useUsageSummary({ upstreamId: '', window: 'day' })
  const upstreams = useUpstreams()
  const mcpServers = useMcpServers()
  const webToolProviders = useWebToolProviders()

  if (status.isPending) {
    return <LoadingState />
  }
  if (status.isError) {
    return <ErrorState error={status.error} onRetry={() => status.refetch()} />
  }

  const data = status.data
  const total = usage.data?.total
  const enabledPlatforms = (upstreams.data?.upstreams ?? []).filter(
    (upstream) => upstream.enabled
  ).length

  return (
    <PageShell
      title={t('overview.title')}
      description={t('overview.description')}
    >
      <div className='grid gap-4 lg:grid-cols-3'>
        <Card>
          <CardHeader>
            <CardDescription className='flex items-center gap-1.5'>
              <Activity className='size-3.5' />
              {t('overview.todayRequests')}
            </CardDescription>
            <CardTitle className='text-2xl'>
              {total ? formatCount(total.requests) : '—'}
            </CardTitle>
          </CardHeader>
          <CardContent className='text-sm text-muted-foreground'>
            {total
              ? t('common.successFailed', {
                  ok: formatCount(total.succeeded),
                  bad: formatCount(total.failed),
                })
              : t('overview.noUsageData')}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardDescription className='flex items-center gap-1.5'>
              <Layers className='size-3.5' />
              {t('overview.mainModels')}
            </CardDescription>
            <CardTitle className='text-2xl'>{data.publishedModelCount}</CardTitle>
          </CardHeader>
          <CardContent className='text-sm text-muted-foreground'>
            <Link to='/models' className='underline underline-offset-4'>
              {t('overview.manageModels')}
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardDescription className='flex items-center gap-1.5'>
              <Clock className='size-3.5' />
              {t('overview.uptime')}
            </CardDescription>
            <CardTitle className='text-2xl'>
              {formatUptime(data.uptimeSec)}
            </CardTitle>
          </CardHeader>
          <CardContent className='text-sm text-muted-foreground'>
            {t('overview.version', {
              version: data.version || t('overview.unknownVersion'),
            })}
          </CardContent>
        </Card>
      </div>

      <Separator className='my-6' />

      <Card>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-base'>
            <Boxes className='size-4' />
            {t('overview.statsTitle')}
          </CardTitle>
        </CardHeader>
        <CardContent className='grid gap-3 sm:grid-cols-3'>
          <StatCell
            label={t('overview.enabledPlatforms')}
            value={enabledPlatforms}
            query={upstreams}
          />
          <StatCell
            label={t('overview.mcpServers')}
            value={mcpServers.data?.servers.length ?? 0}
            query={mcpServers}
          />
          <StatCell
            label={t('overview.webSearchSources')}
            value={webToolProviders.data?.providers.length ?? 0}
            query={webToolProviders}
          />
        </CardContent>
      </Card>

      <Separator className='my-6' />

      <Card>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-base'>
            <Activity className='size-4' />
            {t('overview.todayUsage')}
          </CardTitle>
          <CardDescription>{t('overview.usageByPlatform')}</CardDescription>
        </CardHeader>
        <CardContent className='grid gap-3'>
          {usage.isPending ? (
            <LoadingState label={t('usage.loadingUsage')} />
          ) : usage.isError ? (
            <ErrorState error={usage.error} onRetry={() => usage.refetch()} />
          ) : (usage.data?.byUpstream.length ?? 0) === 0 ? (
            <EmptyState title={t('overview.noRequestsToday')} />
          ) : (
            usage.data?.byUpstream.map((bucket) => (
              <div
                key={bucket.key}
                className='flex items-center justify-between gap-3 rounded-lg border p-3 text-sm'
              >
                <span className='font-medium'>{bucket.key}</span>
                <span className='font-mono text-muted-foreground'>
                  {t('overview.inOut', {
                    in: formatCompact(bucket.summary?.promptTokens ?? 0n),
                    out: formatCompact(bucket.summary?.completionTokens ?? 0n),
                  })}
                </span>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </PageShell>
  )
}
