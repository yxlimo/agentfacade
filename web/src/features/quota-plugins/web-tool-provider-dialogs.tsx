import { create } from '@bufbuild/protobuf'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { EmptyState, ErrorState, LoadingState } from '@/components/async-state'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useConfig } from '@/features/config/api'
import { ConfigItemsTable } from '@/features/config/config-items'
import { useTestWebToolProvider } from '@/features/quota-plugins/web-tool-providers'
import {
  ConfigItemSchema,
  ConfigKind,
  ConfigUnit,
  type ConfigItem,
  type WebToolProvider,
  type WebToolProviderConfigField,
  type WebToolProviderTemplate,
} from '@/gen/agentfacade/admin/v1/admin_pb'

function configKindOf(type: string): ConfigKind {
  if (type === 'number') return ConfigKind.NUMBER
  if (type === 'boolean') return ConfigKind.BOOLEAN
  return ConfigKind.STRING
}

/** 把 provider 声明的 config_fields 与 ListConfig 按 key 对齐成 ConfigItemsTable 的行。 */
export function webToolConfigItems(
  fields: readonly WebToolProviderConfigField[],
  items: readonly ConfigItem[]
): ConfigItem[] {
  const byKey = new Map(items.map((item) => [item.key, item]))
  return fields
    .filter((field) => field.key !== '')
    .map((field) => {
      const fromConfig = byKey.get(field.key)
      return create(ConfigItemSchema, {
        key: field.key,
        label: field.label || fromConfig?.label || field.key,
        description: field.description || fromConfig?.description || '',
        // 敏感项只写不读：真值不从 ListConfig 回显。
        value: field.secret ? '' : (fromConfig?.value ?? ''),
        fallback: fromConfig?.fallback ?? field.fallback,
        source: fromConfig?.source ?? 'default',
        group: fromConfig?.group ?? '',
        secret: field.secret,
        hasValue: fromConfig?.hasValue ?? false,
        overrideValue: fromConfig?.overrideValue ?? '',
        kind: configKindOf(field.type),
        unit: fromConfig?.unit ?? ConfigUnit.UNSPECIFIED,
        hasMin: fromConfig?.hasMin ?? false,
        minValue: fromConfig?.minValue ?? 0n,
        hasMax: fromConfig?.hasMax ?? false,
        maxValue: fromConfig?.maxValue ?? 0n,
        pluginId: fromConfig?.pluginId ?? '',
        beta: fromConfig?.beta ?? false,
      })
    })
}

/** 添加模板弹框里只读展示这个 provider 需要的配置字段。 */
export function WebToolConfigFields({
  fields,
}: {
  fields: readonly WebToolProviderConfigField[]
}) {
  const { t } = useTranslation()
  if (fields.length === 0) return null
  return (
    <div className='rounded-md border'>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('quotaPlugins.webProviderConfigFields')}</TableHead>
            <TableHead>{t('quotaPlugins.webProviderConfigDefault')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {fields.map((field) => (
            <TableRow key={field.key}>
              <TableCell>
                <div className='grid gap-0.5'>
                  <span className='font-medium' title={field.key}>
                    {field.label || field.key}
                  </span>
                  {field.description ? (
                    <span className='text-xs text-muted-foreground'>
                      {field.description}
                    </span>
                  ) : null}
                </div>
              </TableCell>
              <TableCell>
                <span className='font-mono text-xs'>
                  {field.secret
                    ? t('configPage.notSet')
                    : field.fallback || '—'}
                </span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

export function selectedTemplateOf(
  templates: readonly WebToolProviderTemplate[],
  id: string
): WebToolProviderTemplate | undefined {
  return templates.find((template) => template.id === id)
}

/** 已添加搜索源的配置弹框：复用 ConfigItemsTable 的编辑、敏感项只写不读与清回默认。 */
export function WebToolConfigDialog({
  provider,
  onClose,
}: {
  provider: WebToolProvider | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const config = useConfig()
  const items = useMemo(
    () => webToolConfigItems(provider?.configFields ?? [], config.data?.items ?? []),
    [provider, config.data]
  )

  return (
    <Dialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className='max-h-[85vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {t('quotaPlugins.webProviderConfigTitle', {
              label: provider?.label ?? '',
            })}
          </DialogTitle>
        </DialogHeader>
        {config.isPending ? (
          <LoadingState label={t('quotaPlugins.webProviderConfigLoading')} />
        ) : config.isError ? (
          <ErrorState error={config.error} onRetry={() => config.refetch()} />
        ) : items.length === 0 ? (
          <EmptyState title={t('quotaPlugins.webProviderConfigEmpty')} />
        ) : (
          <div className='max-h-[65vh] overflow-auto rounded-md border'>
            <ConfigItemsTable items={items} pendingRestart={false} />
          </div>
        )}
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>
            {t('quotaPlugins.webProviderCancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 搜索源测试弹框：把 TestWebToolProvider 的 ok / message / result 原样显示出来。 */
export function WebToolTestDialog({
  provider,
  onClose,
}: {
  provider: WebToolProvider | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  const test = useTestWebToolProvider()
  const [query, setQuery] = useState('')
  const [numResults, setNumResults] = useState('')
  const data = test.data

  return (
    <Dialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className='max-h-[85vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle>
            {t('quotaPlugins.webProviderTestTitle', {
              label: provider?.label ?? '',
            })}
          </DialogTitle>
        </DialogHeader>
        <div className='grid gap-3'>
          <div className='grid gap-2'>
            <Label htmlFor='web-tool-test-query'>
              {t('quotaPlugins.webProviderTestQuery')}
            </Label>
            <Input
              id='web-tool-test-query'
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className='grid gap-2'>
            <Label htmlFor='web-tool-test-num-results'>
              {t('quotaPlugins.webProviderTestNumResults')}
            </Label>
            <Input
              id='web-tool-test-num-results'
              type='number'
              min={1}
              step={1}
              value={numResults}
              onChange={(event) => setNumResults(event.target.value)}
            />
          </div>
          {test.isError ? (
            <ErrorState error={test.error} />
          ) : null}
          {data ? (
            <div className='grid gap-2'>
              <span className='text-sm font-medium'>
                {t(
                  data.ok
                    ? 'quotaPlugins.webProviderTestOk'
                    : 'quotaPlugins.webProviderTestFailed'
                )}
              </span>
              {data.message ? (
                <p
                  role={data.ok ? undefined : 'alert'}
                  className={data.ok ? 'text-sm' : 'text-sm text-destructive'}
                >
                  {data.message}
                </p>
              ) : null}
              {data.result ? (
                <pre className='max-h-64 overflow-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs'>
                  {data.result}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={onClose}>
            {t('quotaPlugins.webProviderCancel')}
          </Button>
          <Button
            disabled={!provider || !query.trim() || test.isPending}
            onClick={() => {
              if (!provider) return
              const count = numResults.trim() === '' ? 0 : Number(numResults)
              test.mutate({
                id: provider.id,
                query: query.trim(),
                numResults:
                  Number.isFinite(count) && count > 0 ? Math.floor(count) : 0,
              })
            }}
          >
            {t('quotaPlugins.webProviderTestAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
