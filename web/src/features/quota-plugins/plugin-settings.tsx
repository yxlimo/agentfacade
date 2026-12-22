import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Cog } from 'lucide-react'
import { ErrorState, LoadingState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { ConfigItemsTable } from '@/features/config/config-items'
import { useSetPluginCheckinEnabled } from '@/features/open-platforms/api'
import { WebSearchSourcesSection } from '@/features/quota-plugins/web-search-sources'
import {
  PluginCapability,
  type ConfigItem,
  type Plugin,
} from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 一个插件的设置：齿轮按钮 + 弹框。
 *
 * 弹框里两块，能同时存在：
 * - 签到开关（只有带 BENEFITS 能力的插件才有）：初值是 Plugin.checkinEnabled，
 *   改一次调 SetPluginCheckinEnabled，成功与否由 api 层弹 toast。
 * - 配置项表格（ConfigItemsTable 那一份）：保存、清回默认、待重启提示都在里面。
 *
 * 配置项还没取到或取不到时，弹框里照实说（加载态/错误态），不摆一张空表。
 */
export function PluginSettingsButton({
  plugin,
  items,
  loading,
  error,
  pendingRestart,
  onRetry,
}: {
  plugin: Plugin
  /** 归这个插件的配置项（别的插件与平台固定项不在这里）。 */
  items: ConfigItem[]
  /** 配置项还在取。 */
  loading: boolean
  /** 改完配置项要重启才生效（服务端 Config.pendingRestart）。 */
  pendingRestart: boolean
  error: unknown
  /** 取不到时重试。 */
  onRetry: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const setCheckin = useSetPluginCheckinEnabled()
  const hasCheckin = plugin.capabilities.includes(PluginCapability.BENEFITS)
  const isWebTools = plugin.id === 'web-tools'
  const label = t('quotaPlugins.settingsAria', { label: plugin.label })

  return (
    <>
      <Button
        size='icon-sm'
        variant='ghost'
        title={label}
        aria-label={label}
        onClick={() => setOpen(true)}
      >
        <Cog />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='max-h-[85vh] overflow-y-auto'>
          <DialogHeader>
            <DialogTitle>
              {t('quotaPlugins.settingsTitle', { label: plugin.label })}
            </DialogTitle>
            <DialogDescription>
              {t('quotaPlugins.settingsDescription')}
            </DialogDescription>
          </DialogHeader>

          {hasCheckin ? (
            <div className='flex items-start justify-between gap-3 rounded-md border px-3 py-2'>
              <div className='grid gap-0.5'>
                <span className='text-sm font-medium'>
                  {t('quotaPlugins.checkinEnable')}
                </span>
                <span className='text-xs text-muted-foreground'>
                  {t('quotaPlugins.checkinHint')}
                </span>
              </div>
              <Switch
                checked={plugin.checkinEnabled}
                disabled={
                  setCheckin.isPending &&
                  setCheckin.variables?.pluginId === plugin.id
                }
                onCheckedChange={(checked) =>
                  setCheckin.mutate({ pluginId: plugin.id, enabled: checked })
                }
                aria-label={t('quotaPlugins.checkinSwitchAria', {
                  label: plugin.label,
                })}
              />
            </div>
          ) : null}
          {isWebTools ? <WebSearchSourcesSection /> : null}


          {loading ? (
            <LoadingState label={t('quotaPlugins.settingsLoading')} />
          ) : error ? (
            <ErrorState error={error} onRetry={onRetry} />
          ) : items.length > 0 ? (
            <div className='max-h-[65vh] overflow-auto rounded-md border'>
              <ConfigItemsTable items={items} pendingRestart={pendingRestart} />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
