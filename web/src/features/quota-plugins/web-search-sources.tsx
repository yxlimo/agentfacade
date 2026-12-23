import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { EmptyState, ErrorState, LoadingState } from '@/components/async-state'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableActionCell,
  TableActionHead,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  useSetWebToolProviderOrder,
  useSetWebToolProviderState,
  useWebToolProviders,
} from '@/features/quota-plugins/web-tool-providers'
import type { WebToolProvider } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 搜索源的共享状态处理：弹框里的「搜索源」区与独立的 Web 工具页共用这一份。
 *
 * - 列表照服务端顺序渲染（已启用在前按配置顺序、未启用在后按目录顺序），不在前端重排
 * - 启用开关改 enabled，聚合开关只在启用时可动；都只发改到的那一格
 * - 上移 / 下移只对已启用列表有效，发完整新排列，校验与落库在服务端
 * - 状态一律以服务端返回为准：开关不自己翻，都等 mutation 成功后重取列表
 */
function useWebSearchSources() {
  const providersQuery = useWebToolProviders()
  const setState = useSetWebToolProviderState()
  const setOrder = useSetWebToolProviderOrder()
  const providers = providersQuery.data?.providers ?? []
  const enabledProviders = providers.filter((provider) => provider.enabled)
  const pending = setState.isPending || setOrder.isPending

  const move = (provider: WebToolProvider, delta: number) => {
    const ids = enabledProviders.map((item) => item.id)
    const index = ids.indexOf(provider.id)
    const target = index + delta
    if (index < 0 || target < 0 || target >= ids.length) return
    const next = [...ids]
    ;[next[index], next[target]] = [next[target], next[index]]
    setOrder.mutate({ ids: next })
  }

  return { providersQuery, providers, enabledProviders, pending, setState, move }
}

type SourcesState = ReturnType<typeof useWebSearchSources>

function EnableSwitch({
  provider,
  pending,
  setState,
}: {
  provider: WebToolProvider
  pending: boolean
  setState: SourcesState['setState']
}) {
  const { t } = useTranslation()
  return (
    <Switch
      checked={provider.enabled}
      disabled={pending}
      onCheckedChange={(checked) =>
        setState.mutate({ id: provider.id, enabled: checked })
      }
      aria-label={t('quotaPlugins.webProviderEnableAria', {
        label: provider.label,
      })}
    />
  )
}

function AggregateSwitch({
  provider,
  pending,
  setState,
}: {
  provider: WebToolProvider
  pending: boolean
  setState: SourcesState['setState']
}) {
  const { t } = useTranslation()
  return (
    <Switch
      checked={provider.aggregate}
      disabled={pending || !provider.enabled}
      onCheckedChange={(checked) =>
        setState.mutate({ id: provider.id, aggregate: checked })
      }
      aria-label={t('quotaPlugins.webProviderAggregateAria', {
        label: provider.label,
      })}
    />
  )
}

function MoveButtons({
  provider,
  enabledIndex,
  enabledCount,
  pending,
  move,
}: {
  provider: WebToolProvider
  enabledIndex: number
  enabledCount: number
  pending: boolean
  move: SourcesState['move']
}) {
  const { t } = useTranslation()
  return (
    <>
      <Button
        size='icon-sm'
        variant='ghost'
        disabled={pending || !provider.enabled || enabledIndex <= 0}
        onClick={() => move(provider, -1)}
        aria-label={t('quotaPlugins.webProviderMoveUpAria', {
          label: provider.label,
        })}
      >
        <ChevronUp />
      </Button>
      <Button
        size='icon-sm'
        variant='ghost'
        disabled={
          pending ||
          !provider.enabled ||
          enabledIndex < 0 ||
          enabledIndex >= enabledCount - 1
        }
        onClick={() => move(provider, 1)}
        aria-label={t('quotaPlugins.webProviderMoveDownAria', {
          label: provider.label,
        })}
      >
        <ChevronDown />
      </Button>
    </>
  )
}

/**
 * web-tools 设置弹框顶部的「搜索源」区：每个已实现搜索源一行。
 * 每行三个动手的地方：启用开关、参与聚合开关、上移 / 下移。
 */
export function WebSearchSourcesSection() {
  const { t } = useTranslation()
  const { providersQuery, providers, enabledProviders, pending, setState, move } =
    useWebSearchSources()

  return (
    <section
      aria-label={t('quotaPlugins.webSearchSourcesTitle')}
      className='grid gap-2 rounded-md border px-3 py-2'
    >
      <h3 className='text-sm font-medium'>
        {t('quotaPlugins.webSearchSourcesTitle')}
      </h3>
      {providersQuery.isPending ? (
        <LoadingState label={t('quotaPlugins.webSearchSourcesLoading')} />
      ) : providersQuery.isError ? (
        <ErrorState
          error={providersQuery.error}
          onRetry={() => providersQuery.refetch()}
        />
      ) : (
        providers.map((provider) => (
          <div
            key={provider.id}
            className='flex items-center gap-3'
            role='listitem'
            aria-label={provider.label}
          >
            <span className='min-w-0 flex-1 truncate text-sm'>
              {provider.label}
            </span>
            <EnableSwitch
              provider={provider}
              pending={pending}
              setState={setState}
            />
            <AggregateSwitch
              provider={provider}
              pending={pending}
              setState={setState}
            />
            <MoveButtons
              provider={provider}
              enabledIndex={enabledProviders.indexOf(provider)}
              enabledCount={enabledProviders.length}
              pending={pending}
              move={move}
            />
          </div>
        ))
      )}
    </section>
  )
}

/**
 * Web 工具独立页的搜索源表格：与弹框区共用同一份状态处理，
 * 只是把同一批控件摆进完整表格（label / id / capabilities / 状态 / 聚合 / 顺序 / 操作）。
 */
export function WebSearchSourcesTable() {
  const { t } = useTranslation()
  const { providersQuery, providers, enabledProviders, pending, setState, move } =
    useWebSearchSources()

  if (providersQuery.isPending) {
    return (
      <LoadingState label={t('quotaPlugins.webSearchSourcesLoading')} />
    )
  }
  if (providersQuery.isError) {
    return (
      <ErrorState
        error={providersQuery.error}
        onRetry={() => providersQuery.refetch()}
      />
    )
  }
  if (providers.length === 0) {
    return (
      <EmptyState
        title={t('webTools.empty')}
        description={t('webTools.emptyHint')}
      />
    )
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{t('webTools.headerProvider')}</TableHead>
          <TableHead>{t('webTools.headerCapabilities')}</TableHead>
          <TableHead>{t('webTools.headerState')}</TableHead>
          <TableHead>{t('webTools.headerAggregate')}</TableHead>
          <TableHead>{t('webTools.headerOrder')}</TableHead>
          <TableActionHead>{t('webTools.headerActions')}</TableActionHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {providers.map((provider) => (
          <TableRow key={provider.id}>
            <TableCell>
              <div className='grid gap-0.5'>
                <span className='font-medium'>{provider.label}</span>
                <span className='font-mono text-xs text-muted-foreground'>
                  {provider.id}
                </span>
              </div>
            </TableCell>
            <TableCell>
              {provider.capabilities.length > 0
                ? provider.capabilities.join(', ')
                : '—'}
            </TableCell>
            <TableCell>
              <div className='flex items-center gap-2'>
                <EnableSwitch
                  provider={provider}
                  pending={pending}
                  setState={setState}
                />
                {provider.enabled ? (
                  <Badge>{t('webTools.enabled')}</Badge>
                ) : (
                  <Badge variant='outline'>{t('webTools.disabled')}</Badge>
                )}
              </div>
            </TableCell>
            <TableCell>
              <AggregateSwitch
                provider={provider}
                pending={pending}
                setState={setState}
              />
            </TableCell>
            <TableCell>
              {provider.enabled && provider.order > 0 ? provider.order : '—'}
            </TableCell>
            <TableActionCell>
              <div className='flex items-center justify-center gap-1'>
                <MoveButtons
                  provider={provider}
                  enabledIndex={enabledProviders.indexOf(provider)}
                  enabledCount={enabledProviders.length}
                  pending={pending}
                  move={move}
                />
              </div>
            </TableActionCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
