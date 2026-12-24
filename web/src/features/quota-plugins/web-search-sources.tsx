import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp, Cog, FlaskConical, Plus, Trash2 } from 'lucide-react'
import { EmptyState, ErrorState, LoadingState } from '@/components/async-state'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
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
  useAddWebToolProvider,
  useRemoveWebToolProvider,
  useSetWebToolProviderOrder,
  useSetWebToolProviderState,
  useWebToolProviderTemplates,
  useWebToolProviders,
} from '@/features/quota-plugins/web-tool-providers'
import {
  WebToolConfigDialog,
  WebToolConfigFields,
  WebToolTestDialog,
  selectedTemplateOf,
} from '@/features/quota-plugins/web-tool-provider-dialogs'
import type { WebToolProvider } from '@/gen/agentfacade/admin/v1/admin_pb'

/**
 * 搜索源的共享状态处理：弹框里的「搜索源」区与独立的 Web 工具页共用这一份。
 *
 * - 列表只渲染已添加行（ListWebToolProviders），照服务端顺序，不在前端重排；
 *   停用行仍留在列表里，模板不进主列表，只能通过「添加搜索源」弹窗选择
 * - 启用开关改 enabled，聚合开关只在启用时可动；都只发改到的那一格
 * - 上移 / 下移只对已启用列表有效，发完整新排列，校验与落库在服务端
 * - 状态一律以服务端返回为准：开关不自己翻，都等 mutation 成功后重取列表
 */
function useWebSearchSources() {
  const providersQuery = useWebToolProviders()
  const setState = useSetWebToolProviderState()
  const setOrder = useSetWebToolProviderOrder()
  const remove = useRemoveWebToolProvider()
  const providers = providersQuery.data?.providers ?? []
  const enabledProviders = providers.filter((provider) => provider.enabled)
  const pending = setState.isPending || setOrder.isPending || remove.isPending

  const move = (provider: WebToolProvider, delta: number) => {
    const ids = enabledProviders.map((item) => item.id)
    const index = ids.indexOf(provider.id)
    const target = index + delta
    if (index < 0 || target < 0 || target >= ids.length) return
    const next = [...ids]
    ;[next[index], next[target]] = [next[target], next[index]]
    setOrder.mutate({ ids: next })
  }

  return { providersQuery, providers, enabledProviders, pending, setState, remove, move }
}

type SourcesState = ReturnType<typeof useWebSearchSources>

/**
 * 「添加搜索源」按钮加弹窗：选项是模板目录减掉已添加 id 的差集。
 * 没有可选模板时显示提示并禁用添加；确认成功才关弹窗，失败由 mutation 的
 * toast 报错，弹窗保留，列表靠服务端刷新对齐。
 */
export function AddWebSearchSourceButton() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const providersQuery = useWebToolProviders()
  const templatesQuery = useWebToolProviderTemplates(open)
  const add = useAddWebToolProvider()

  const addedIds = new Set(
    (providersQuery.data?.providers ?? []).map((provider) => provider.id),
  )
  const available = (templatesQuery.data?.templates ?? []).filter(
    (template) => !addedIds.has(template.id),
  )

  useEffect(() => {
    if (
      available.length > 0 &&
      !available.some((template) => template.id === selectedId)
    ) {
      setSelectedId(available[0].id)
    }
    // available 每次渲染都是新数组，只认它的内容变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [available.map((template) => template.id).join(','), selectedId])

  const selectedTemplate = selectedTemplateOf(
    templatesQuery.data?.templates ?? [],
    selectedId
  )
  const close = () => setOpen(false)

  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Plus />
        {t('quotaPlugins.webProviderAdd')}
      </Button>
      <Dialog open={open} onOpenChange={(next) => (!next ? close() : setOpen(true))}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t('quotaPlugins.webProviderAdd')}</DialogTitle>
          </DialogHeader>
          {templatesQuery.isPending ? (
            <LoadingState label={t('quotaPlugins.webSearchSourcesLoading')} />
          ) : templatesQuery.isError ? (
            <ErrorState
              error={templatesQuery.error}
              onRetry={() => templatesQuery.refetch()}
            />
          ) : available.length === 0 ? (
            <p className='text-sm text-muted-foreground'>
              {t('quotaPlugins.webProviderNoAvailable')}
            </p>
          ) : (
            <div className='grid gap-2'>
              <Label htmlFor='web-search-source-template'>
                {t('quotaPlugins.webSearchSourcesTitle')}
              </Label>
              <Select value={selectedId} onValueChange={setSelectedId}>
                <SelectTrigger id='web-search-source-template' className='w-full'>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {available.map((template) => (
                    <SelectItem key={template.id} value={template.id}>
                      {template.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <WebToolConfigFields fields={selectedTemplate?.configFields ?? []} />
            </div>
          )}
          <DialogFooter>
            <Button variant='outline' onClick={close}>
              {t('quotaPlugins.webProviderCancel')}
            </Button>
            <Button
              disabled={available.length === 0 || !selectedId || add.isPending}
              onClick={() =>
                add.mutate({ id: selectedId }, { onSuccess: () => close() })
              }
            >
              {t('quotaPlugins.webProviderAddAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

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

function RemoveButton({
  provider,
  pending,
  onRemoveTarget,
}: {
  provider: WebToolProvider
  pending: boolean
  onRemoveTarget: (provider: WebToolProvider) => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      size='icon-sm'
      variant='ghost'
      disabled={pending}
      onClick={() => onRemoveTarget(provider)}
      aria-label={t('quotaPlugins.webProviderRemoveAria', {
        label: provider.label,
      })}
    >
      <Trash2 />
    </Button>
  )
}

function ConfigButton({
  provider,
  onOpen,
}: {
  provider: WebToolProvider
  onOpen: (provider: WebToolProvider) => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      size='icon-sm'
      variant='ghost'
      onClick={() => onOpen(provider)}
      aria-label={t('quotaPlugins.webProviderConfigAria', {
        label: provider.label,
      })}
    >
      <Cog />
    </Button>
  )
}

function TestButton({
  provider,
  onOpen,
}: {
  provider: WebToolProvider
  onOpen: (provider: WebToolProvider) => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      size='icon-sm'
      variant='ghost'
      onClick={() => onOpen(provider)}
      aria-label={t('quotaPlugins.webProviderTestAria', {
        label: provider.label,
      })}
    >
      <FlaskConical />
    </Button>
  )
}

/** 移除确认：确认后调 RemoveWebToolProvider，失败由 mutation 的 toast 报错，不伪造成功。 */
function RemoveConfirmDialog({
  provider,
  pending,
  remove,
  onClose,
}: {
  provider: WebToolProvider | null
  pending: boolean
  remove: SourcesState['remove']
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <AlertDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <AlertDialogContent aria-describedby={undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('quotaPlugins.webProviderRemoveTitle', {
              label: provider?.label ?? '',
            })}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('quotaPlugins.webProviderCancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant='destructive'
            disabled={pending || !provider}
            onClick={() => {
              const target = provider
              onClose()
              if (!target) return
              remove.mutate({ id: target.id })
            }}
          >
            {t('quotaPlugins.webProviderRemove')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * web-tools 设置弹框顶部的「搜索源」区：每个已添加搜索源一行。
 * 每行动手的地方：启用开关、参与聚合开关、上移 / 下移、移除。
 */
export function WebSearchSourcesSection() {
  const { t } = useTranslation()
  const { providersQuery, providers, enabledProviders, pending, setState, remove, move } =
    useWebSearchSources()
  const [removeTarget, setRemoveTarget] = useState<WebToolProvider | null>(null)
  const [configTarget, setConfigTarget] = useState<WebToolProvider | null>(null)
  const [testTarget, setTestTarget] = useState<WebToolProvider | null>(null)

  return (
    <section
      aria-label={t('quotaPlugins.webSearchSourcesTitle')}
      className='grid gap-2 rounded-md border px-3 py-2'
    >
      <div className='flex items-center justify-between gap-2'>
        <h3 className='text-sm font-medium'>
          {t('quotaPlugins.webSearchSourcesTitle')}
        </h3>
        <AddWebSearchSourceButton />
      </div>
      {providersQuery.isPending ? (
        <LoadingState label={t('quotaPlugins.webSearchSourcesLoading')} />
      ) : providersQuery.isError ? (
        <ErrorState
          error={providersQuery.error}
          onRetry={() => providersQuery.refetch()}
        />
      ) : providers.length === 0 ? (
        <p className='text-sm text-muted-foreground'>{t('webTools.empty')}</p>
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
            <ConfigButton provider={provider} onOpen={setConfigTarget} />
            <TestButton provider={provider} onOpen={setTestTarget} />
            <RemoveButton
              provider={provider}
              pending={pending}
              onRemoveTarget={setRemoveTarget}
            />
          </div>
        ))
      )}
      <RemoveConfirmDialog
        provider={removeTarget}
        pending={remove.isPending}
        remove={remove}
        onClose={() => setRemoveTarget(null)}
      />
      <WebToolConfigDialog
        provider={configTarget}
        onClose={() => setConfigTarget(null)}
      />
      <WebToolTestDialog
        provider={testTarget}
        onClose={() => setTestTarget(null)}
      />
    </section>
  )
}

/**
 * Web 工具独立页的搜索源表格：与弹框区共用同一份状态处理，
 * 只是把同一批控件摆进完整表格（label / id / capabilities / 状态 / 启用 / 聚合 / 操作）。
 * 独立页把「添加搜索源」放在 PageShell 的 actions 里时传 hideAddButton，避免同名按钮出现两处。
 */
export function WebSearchSourcesTable({
  hideAddButton = false,
}: {
  hideAddButton?: boolean
}) {
  const { t } = useTranslation()
  const { providersQuery, providers, enabledProviders, pending, setState, remove, move } =
    useWebSearchSources()
  const [removeTarget, setRemoveTarget] = useState<WebToolProvider | null>(null)
  const [configTarget, setConfigTarget] = useState<WebToolProvider | null>(null)
  const [testTarget, setTestTarget] = useState<WebToolProvider | null>(null)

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
      <div className='grid gap-3'>
        <EmptyState title={t('webTools.empty')} />
        {!hideAddButton ? (
          <div className='flex justify-end'>
            <AddWebSearchSourceButton />
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className='grid gap-3'>
      {!hideAddButton ? (
        <div className='flex justify-end'>
          <AddWebSearchSourceButton />
        </div>
      ) : null}
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('webTools.headerProvider')}</TableHead>
            <TableHead>{t('webTools.headerCapabilities')}</TableHead>
            <TableHead>{t('webTools.headerState')}</TableHead>
            <TableHead>{t('webTools.headerEnabled')}</TableHead>
            <TableHead>{t('webTools.headerAggregate')}</TableHead>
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
                {provider.enabled ? (
                  <Badge>{t('webTools.enabled')}</Badge>
                ) : (
                  <Badge variant='outline'>{t('webTools.disabled')}</Badge>
                )}
              </TableCell>
              <TableCell>
                <EnableSwitch
                  provider={provider}
                  pending={pending}
                  setState={setState}
                />
              </TableCell>
              <TableCell>
                <AggregateSwitch
                  provider={provider}
                  pending={pending}
                  setState={setState}
                />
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
                  <ConfigButton provider={provider} onOpen={setConfigTarget} />
                  <TestButton provider={provider} onOpen={setTestTarget} />
                  <RemoveButton
                    provider={provider}
                    pending={pending}
                    onRemoveTarget={setRemoveTarget}
                  />
                </div>
              </TableActionCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <RemoveConfirmDialog
        provider={removeTarget}
        pending={remove.isPending}
        remove={remove}
        onClose={() => setRemoveTarget(null)}
      />
      <WebToolConfigDialog
        provider={configTarget}
        onClose={() => setConfigTarget(null)}
      />
      <WebToolTestDialog
        provider={testTarget}
        onClose={() => setTestTarget(null)}
      />
    </div>
  )
}
