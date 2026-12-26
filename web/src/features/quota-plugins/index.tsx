import { useMemo, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ExpandableRow, useSingleExpanded } from '@/components/expandable-row'
import { PageShell } from '@/components/layout/page-shell'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '@/components/async-state'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useConfig } from '@/features/config/api'
import { pluginIdOf } from '@/features/config/config-items'
import { PluginCheckinPanel } from '@/features/benefits/plugin-checkin-panel'
import { ZcodeClaimPanel } from '@/features/quota-plugins/zcode-claim/zcode-claim-panel'
import { PluginSettingsButton } from '@/features/quota-plugins/plugin-settings'
import {
  useInstallPluginFromGit,
  usePlugins,
  useSetPluginState,
} from '@/features/open-platforms/api'
import { useUpstreams } from '@/features/upstreams/api'
import {
  PluginCapability,
  PluginState,
  type Plugin,
  type PluginPlatform,
  type Upstream,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { platformVisibleFor } from '@/lib/server-data'
import { describeErrorText } from '@/lib/errors'

/**
 * 插件列表页：服务端登记的插件，一行一个，带开关；web-tools 不是插件，不在这里显示。
 *
 * 每行 Switch 直接改插件 state（OFF/ACTIVE）；成功后失效 plugins/
 * upstreams 两键（失效表在 server-data.ts，这里不手写 key）。
 * 启用的插件如果匹配到了有账号的平台，名字右边标「已生效」。
 *
 * 设置不再摆在行里：每行右侧一个齿轮，点开弹框改这个插件的设置（配置项来自
 * ListConfig，按 plugin_id 归位）。没有设置项的插件不摆齿轮。
 *
 * 带 BENEFITS 能力的插件行可以展开：展开区是这个插件名下平台的签到详情。
 * 别的插件没有可展开的东西，也不摆一个空面板占位。
 */
export function QuotaPluginsPage() {
  const { t } = useTranslation()
  const pluginsQuery = usePlugins()
  const upstreams = useUpstreams()
  const config = useConfig()
  const setPluginState = useSetPluginState()
  const installFromGit = useInstallPluginFromGit()
  const [installUrl, setInstallUrl] = useState('')
  const [installError, setInstallError] = useState('')
  const [installSuccess, setInstallSuccess] = useState('')

  const submitInstall = async (event: FormEvent) => {
    event.preventDefault()
    const url = installUrl.trim()
    if (!url) return
    setInstallError('')
    setInstallSuccess('')
    try {
      const result = await installFromGit.mutateAsync(url)
      setInstallUrl('')
      setInstallSuccess(
        result.message?.trim() || t('quotaPlugins.installFromGitSuccess')
      )
    } catch (error) {
      setInstallError(describeErrorText(error, t))
    }
  }

  /** 展开着的那个插件。 */
  const expandedRows = useSingleExpanded<string>()
  const plugins = useMemo(
    () =>
      (pluginsQuery.data?.plugins ?? []).filter(
        (plugin) => plugin.id !== 'web-tools'
      ),
    [pluginsQuery.data]
  )
  const platforms = useMemo(
    () => upstreams.data?.upstreams ?? [],
    [upstreams.data]
  )
  /** 平台 id → 平台行：插件自带的平台清单只有 id，账号要回表里拿。 */
  const upstreamOf = useMemo(
    () => new Map(platforms.map((upstream) => [upstream.id, upstream])),
    [platforms]
  )

  if (pluginsQuery.isPending || upstreams.isPending) {
    return <LoadingState />
  }
  if (pluginsQuery.isError) {
    return (
      <ErrorState
        error={pluginsQuery.error}
        onRetry={() => pluginsQuery.refetch()}
      />
    )
  }
  if (upstreams.isError) {
    return (
      <ErrorState error={upstreams.error} onRetry={() => upstreams.refetch()} />
    )
  }

  // 插件自带清单 ∩ 可见行（off 时前端不渲染它的行，与平台页同一判据）。
  const matchedOf = (pluginId: string): Upstream[] =>
    (plugins.find((plugin) => plugin.id === pluginId)?.platforms ?? [])
      .map((entry: PluginPlatform) => upstreamOf.get(entry.platformId))
      .filter(
        (row): row is Upstream =>
          row !== undefined && platformVisibleFor(row, plugins)
      )

  const configItemsOf = (pluginId: string) =>
    (config.data?.items ?? []).filter(
      (item) => pluginIdOf(item) === pluginId
    )

  /** 这个插件有没有设置：签到开关算设置，配置项也算。 */
  const hasSettings = (plugin: Plugin, items: number): boolean =>
    plugin.capabilities.includes(PluginCapability.BENEFITS) || items > 0

  /** 齿轮摆不摆：设置项取不到时先摆出来，弹框里会说是加载中还是出错。 */
  const showSettings = (plugin: Plugin, items: number): boolean =>
    hasSettings(plugin, items) || config.isPending || config.isError

  /** 右侧的齿轮与开关：可展开与不可展开的行各渲染一次。 */
  const renderRowActions = (plugin: Plugin) => {
    const items = configItemsOf(plugin.id)
    return (
      <div className='flex shrink-0 items-center gap-2'>
        {showSettings(plugin, items.length) ? (
          <PluginSettingsButton
            plugin={plugin}
            items={items}
            loading={config.isPending}
            error={config.isError ? config.error : null}
            pendingRestart={config.data?.pendingRestart ?? false}
            onRetry={() => config.refetch()}
          />
        ) : null}
        <Switch
          checked={plugin.state === PluginState.ACTIVE}
          disabled={
            plugin.builtin ||
            (setPluginState.isPending &&
              setPluginState.variables?.pluginId === plugin.id)
          }
          onCheckedChange={(checked) => {
            if (plugin.builtin) return
            setPluginState.mutate({
              pluginId: plugin.id,
              state: checked ? PluginState.ACTIVE : PluginState.OFF,
            })
          }}
          aria-label={t('quotaPlugins.switchAria', { label: plugin.label })}
          title={
            plugin.builtin ? t('quotaPlugins.builtinSwitchTitle') : undefined
          }
        />
      </div>
    )
  }

  /** 行上的名字与「已生效」。 */
  const renderRowTitle = (plugin: Plugin) => {
    const active = plugin.state === PluginState.ACTIVE
    const effective =
      active &&
      matchedOf(plugin.id).some(
        (upstream) => (upstream.accounts?.length ?? 0) > 0
      )
    return (
      <>
        <span className='font-medium'>{plugin.label}</span>
        {plugin.builtin ? (
          <Badge variant='outline'>{t('quotaPlugins.builtinBadge')}</Badge>
        ) : null}
        {effective ? (
          <span className='text-xs text-emerald-600 dark:text-emerald-400'>
            {t('quotaPlugins.effective')}
          </span>
        ) : null}
      </>
    )
  }

  return (
    <PageShell
      title={t('quotaPlugins.title')}
      description={t('quotaPlugins.description')}
    >
      <form onSubmit={submitInstall} className='flex flex-col gap-2'>
        <div className='flex items-center gap-2'>
          <Input
            aria-label={t('quotaPlugins.installFromGitLabel')}
            placeholder={t('quotaPlugins.installFromGitPlaceholder')}
            value={installUrl}
            onChange={(event) => setInstallUrl(event.target.value)}
            disabled={installFromGit.isPending}
            className='flex-1'
          />
          <Button
            type='submit'
            disabled={installFromGit.isPending || installUrl.trim() === ''}
          >
            {t('quotaPlugins.installFromGitAction')}
          </Button>
        </div>
        {installError ? (
          <p role='alert' className='text-sm text-destructive'>
            {installError}
          </p>
        ) : null}
        {installSuccess ? (
          <p className='text-sm text-emerald-600 dark:text-emerald-400'>
            {installSuccess}
          </p>
        ) : null}
      </form>
      <Card>
        <CardContent className='px-0'>
          {plugins.length === 0 ? (
            <EmptyState title={t('quotaPlugins.empty')} />
          ) : (
            <div
              role='list'
              aria-label={t('quotaPlugins.listAria')}
              className='grid gap-0'
            >
              {plugins.map((plugin) => {
                const hasBenefits = plugin.capabilities.includes(
                  PluginCapability.BENEFITS
                )
                const rowLabel = t('quotaPlugins.itemAria', {
                  label: plugin.label,
                })
                return (
                  <div
                    key={plugin.id}
                    role='listitem'
                    aria-label={rowLabel}
                    className='border-b last:border-b-0'
                  >
                    {hasBenefits ? (
                      <ExpandableRow
                        id={`plugin-benefits-${plugin.id}`}
                        regionLabel={rowLabel}
                        expanded={expandedRows.isExpanded(plugin.id)}
                        onExpandedChange={(next) =>
                          expandedRows.setExpanded(next ? plugin.id : null)
                        }
                        trigger={({ triggerProps, chevron }) => (
                          <div className='flex items-center gap-2 px-4 py-3'>
                            <button
                              type='button'
                              {...triggerProps}
                              aria-label={t('quotaPlugins.expandAria', {
                                action: t(
                                  expandedRows.isExpanded(plugin.id)
                                    ? 'quotaPlugins.collapse'
                                    : 'quotaPlugins.expand'
                                ),
                                label: plugin.label,
                              })}
                              className='flex min-w-0 flex-1 items-center gap-2 text-left hover:bg-accent'
                            >
                              {chevron}
                              {renderRowTitle(plugin)}
                            </button>
                            {renderRowActions(plugin)}
                          </div>
                        )}
                        content={({ contentProps }) => (
                          <div
                            {...contentProps}
                            className='px-4 pb-4 ps-10'
                          >
                            <PluginCheckinPanel
                              platforms={matchedOf(plugin.id)}
                            />
                          </div>
                        )}
                      />
                    ) : (
                      <div className='flex items-center gap-2 px-4 py-3'>
                        <span className='flex min-w-0 flex-1 items-center gap-2'>
                          {/* 不能展开的行在箭头位置放等宽占位，标题与可展开行对齐。 */}
                          <span
                            aria-hidden='true'
                            data-slot='expand-chevron-placeholder'
                            className='size-4 shrink-0'
                          />
                          {renderRowTitle(plugin)}
                        </span>
                        {renderRowActions(plugin)}
                      </div>
                    )}
                    {/* ZCode 的领取面是插件专属的：挂在这一行下面，不回平台行。 */}
                    {plugin.id === 'zcode' ? (
                      <div className='px-4 pb-4 ps-10'>
                        <ZcodeClaimPanel
                          active={plugin.state === PluginState.ACTIVE}
                          accounts={matchedOf('zcode').flatMap(
                            (upstream) => upstream.accounts ?? []
                          )}
                        />
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </PageShell>
  )
}
