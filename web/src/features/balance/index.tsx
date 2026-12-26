import { RefreshCw } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { PageShell } from '@/components/layout/page-shell'
import { ErrorState } from '@/components/async-state'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { balanceKeys, useRefreshBalance } from '@/features/balance/api'
import { PlatformQuotaRow } from '@/features/balance/platform-row'
import { usePlugins } from '@/features/open-platforms/api'
import { upstreamKeys, useUpstreams } from '@/features/upstreams/api'
import { platformPluginFacts, platformVisibleFor, pluginsById } from '@/lib/server-data'
import { PluginState, type Plugin } from '@/gen/agentfacade/admin/v1/admin_pb'
import { useOrderedPlatforms } from '@/lib/platform-order'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
/**
 * 这一家能不能拿到额度：平台按插件渲染态可见，且额度插件处于启用态。
 *
 * 判据是「额度能力」加「启用中」：还没问、用尽了、插件暂时答不出来，都仍然要
 * 展示这一行；停用插件名下的平台行不展示额度。
 */
function hasQuotaCapability(
  upstream: Upstream,
  plugins: readonly Plugin[]
): boolean {
  if (!platformVisibleFor(upstream, plugins)) return false
  const quotaPluginId = upstream.quotaPluginId.trim()
  if (quotaPluginId !== '') {
    const plugin = pluginsById(plugins).get(quotaPluginId)
    return plugin === undefined || plugin.state !== PluginState.OFF
  }
  const quotaPlugin = platformPluginFacts(upstream, plugins).quotaPlugin
  return quotaPlugin !== undefined && quotaPlugin.state !== PluginState.OFF
}

/**
 * 额度页：有额度能力的平台全部平铺，默认折叠。
 *
 * 行集合来自平台清单（`ListUpstreams`），折叠时摘要直接用平台清单里缓存的
 * `quota`；只有点开一行才发这一家的 GetBalance。没有额度能力的平台不展示。
 */
export function BalancePage() {
  const { t } = useTranslation()
  const platforms = useUpstreams()
  const plugins = usePlugins()
  const refresh = useRefreshBalance('')
  const queryClient = useQueryClient()
  const allPlugins = plugins.data?.plugins ?? []

  // 平台清单：行集合由它定；次序照操作者自己排的那一份（平台页上拖出来的）。
  const platformList = useOrderedPlatforms(
    useMemo(() => platforms.data?.upstreams ?? [], [platforms.data]),
  )
  const quotaPlatforms = useMemo(
    () =>
      platformList.filter((upstream) =>
        hasQuotaCapability(upstream, allPlugins)
      ),
    [platformList, allPlugins],
  )

  const onRefresh = () => {
    refresh.mutate(undefined, {
      onSuccess: () => {
        // 全量刷完：已展开的那几家明细重问一遍；平台清单也重取，折叠行的
        // 缓存摘要才有新数。
        for (const upstream of quotaPlatforms) {
          queryClient.invalidateQueries({
            queryKey: balanceKeys.all(upstream.id),
          })
        }
        queryClient.invalidateQueries({ queryKey: upstreamKeys.all })
      },
    })
  }

  const emptyText =
    platformList.length === 0
      ? t('balance.noPlatforms')
      : t('balance.noQuotaPlatforms')

  return (
    <PageShell
      title={t('balance.title')}
      description={t('balance.description')}
      actions={
        <Button
          variant='outline'
          size='sm'
          disabled={refresh.isPending}
          onClick={onRefresh}
        >
          <RefreshCw
            className={refresh.isPending ? 'size-4 animate-spin' : 'size-4'}
          />
          {t(refresh.isPending ? 'balance.refreshing' : 'balance.refresh')}
        </Button>
      }
    >
      {platforms.isPending || plugins.isPending ? (
        <QuotaSkeletonList />
      ) : platforms.isError ? (
        <ErrorState
          error={platforms.error}
          onRetry={() => platforms.refetch()}
        />
      ) : quotaPlatforms.length === 0 ? (
        <EmptyQuotaCard title={emptyText} />
      ) : (
        <ul aria-label={t('balance.platformQuotas')} className='grid gap-3'>
          {quotaPlatforms.map((upstream) => (
            <PlatformQuotaRow
              key={upstream.id}
              upstream={upstream}
              title={upstream.label?.trim() || upstream.id}
              refreshing={refresh.isPending}
            />
          ))}
        </ul>
      )}
    </PageShell>
  )
}

/**
 * 骨架：平台清单还没回来，先把位置占住。
 */
function QuotaSkeletonList() {
  const { t } = useTranslation()
  return (
    <div>
      <p className='mb-4 text-sm text-muted-foreground'>{t('balance.loading')}</p>
      <ul aria-label={t('balance.platformQuotas')} className='grid gap-3'>
        {[0, 1, 2].map((index) => (
          <li key={index} className='rounded-lg border px-4 py-3'>
            <div className='h-4 w-24 animate-pulse rounded bg-muted' />
            <div className='mt-2 h-3 w-16 animate-pulse rounded bg-muted' />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 没有可展示的平台。 */
function EmptyQuotaCard({ title }: { title: string }) {
  return (
    <Card>
      <CardContent className='py-12 text-center text-sm text-muted-foreground'>
        {title}
      </CardContent>
    </Card>
  )
}
