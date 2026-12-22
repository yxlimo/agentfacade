import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { ErrorState, LoadingState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  useSetWebToolProviderOrder,
  useSetWebToolProviderState,
  useWebToolProviders,
} from '@/features/quota-plugins/web-tool-providers'
import type { WebToolProvider } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * web-tools 设置弹框顶部的「搜索源」区：每个已实现搜索源一行。
 *
 * 每一行三个动手的地方：启用开关、参与聚合开关、上移 / 下移。
 * - 启用开关改 ListWebToolProviders 的 enabled（服务端同时把它移出聚合集）
 * - 聚合开关只在启用时可动；没启用的源不参与调度，摆着能点只会误导
 * - 上移 / 下移只对已启用列表有效，首尾与未启用时按实际可操作状态禁用
 *
 * 状态一律以服务端返回为准：开关不自己翻，都等 mutation 成功后重取列表。
 * 顺序不自己算：发新排列这件事由这里组装，校验与落库在服务端。
 */
export function WebSearchSourcesSection() {
  const { t } = useTranslation()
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
        providers.map((provider) => {
          const enabledIndex = enabledProviders.indexOf(provider)
          return (
            <div
              key={provider.id}
              className='flex items-center gap-3'
              role='listitem'
              aria-label={provider.label}
            >
              <span className='min-w-0 flex-1 truncate text-sm'>
                {provider.label}
              </span>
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
              <Button
                size='icon-sm'
                variant='ghost'
                disabled={
                  pending || !provider.enabled || enabledIndex <= 0
                }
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
                  enabledIndex >= enabledProviders.length - 1
                }
                onClick={() => move(provider, 1)}
                aria-label={t('quotaPlugins.webProviderMoveDownAria', {
                  label: provider.label,
                })}
              >
                <ChevronDown />
              </Button>
            </div>
          )
        })
      )}
    </section>
  )
}
