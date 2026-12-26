// 配置项表格：值列、来源、编辑/清回默认。
//
// 设置页的固定组与插件页的插件设置面板共用这一份，避免两处渲染与
// 编辑纪律分叉（布尔词、毫秒换算、敏感项只写不读都只在这里）。

import { Fragment, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Copy, KeyRound, RotateCcw, Save } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableActionCell,
  TableActionHead,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  useGenerateGatewayApiKey,
  useGatewayApiKey,
  useSetConfig,
  useSetGatewayApiKey,
} from '@/features/config/api'
import {
  ConfigValueField,
  validateDraft,
  type EditingItem,
  type ValueProblem,
} from '@/features/config/value-field'
import {
  displayMilliseconds,
  durationLanguage,
  isMilliseconds,
  msToSecondsText,
  secondsToMsText,
} from '@/features/config/units'
import { ConfigKind, ConfigUnit, type ConfigItem } from '@/gen/agentfacade/admin/v1/admin_pb'

type SourceKey = 'database' | 'environment' | 'default'

const SOURCES: SourceKey[] = ['database', 'environment', 'default']

function isSource(value: string): value is SourceKey {
  return SOURCES.some((source) => source === value)
}

function sourceKey(source: string): `configPage.source.${SourceKey}` | null {
  return isSource(source) ? `configPage.source.${source}` : null
}

/**
 * 配置项归属的插件 id（契约 ConfigItem.pluginId）：空串是平台固定项，
 * 非空表示归某个插件。
 */
export function pluginIdOf(item: ConfigItem): string {
  return (item as ConfigItem & { pluginId?: string }).pluginId ?? ''
}

/**
 * 服务端对敏感项回的是掩码，不是真值。
 *
 * 掩码长得太像值了：一旦把它当输入回传，库里就会写进一个叫 "***" 的
 * 密钥，重启后 parseBool 认不出来，门就开了。所以掩码只是「有没有值」的
 * 提示，绝不当值用。
 */
const SECRET_MASK = '***'

function hasValue(item: ConfigItem): boolean {
  if (item.hasValue) return true
  if (item.source === 'database' || item.source === 'environment') {
    return true
  }
  return Boolean(item.value) && item.value !== SECRET_MASK
}

/**
 * 这一项叫什么。
 *
 * 契约里给了 label（自然语言的名字）。没有 label 就用 description 的第一句。
 * 连名字都没有的（服务端既没给名字也没给说明）返回空 —— 键名是给机器看的，
 * 不摆到界面上，只留在 title 里。
 */
export function itemTitle(item: ConfigItem): string {
  if (item.label.trim()) return item.label.trim()
  const firstSentence = item.description.split(/[。\n]/)[0]?.trim()
  return firstSentence ?? ''
}

/**
 * 标题下面那一行说明。
 */
export function itemDescription(item: ConfigItem): string {
  const description = item.description.trim()
  if (!description) return ''
  if (item.label.trim()) return description
  const first = description.split(/[。\n]/)[0]?.trim() ?? ''
  return description.slice(first.length).replace(/^[。\s]+/, '').trim()
}

type BooleanLabels = { on: string; off: string }

/**
 * 一个值显示给人看的形状：人能读的那一档。
 */
function displayText(
  value: string,
  kind: ConfigKind,
  unit: ConfigUnit,
  labels: BooleanLabels,
  language: ReturnType<typeof durationLanguage>
): string {
  if (!value) return '—'
  if (kind === ConfigKind.BOOLEAN) {
    if (value === 'true') return labels.on
    if (value === 'false') return labels.off
    return value
  }
  if (!isMilliseconds(unit)) return value
  return displayMilliseconds(value, language)
}

/**
 * 弹窗里的初值。
 *
 * 毫秒的项换成秒，换算不做四舍五入：初值必须是库里那个数，面板不替用户定。
 * 布尔没有值时按关闭起手；敏感项的值读不出来，一律从空开始。
 */
function initialDraft(item: ConfigItem): string {
  if (item.secret) return ''
  if (isMilliseconds(item.unit)) return msToSecondsText(item.value)
  const value = item.value.trim()
  if (item.kind === ConfigKind.BOOLEAN) return value === '' ? 'false' : value
  return item.value
}

/** 发给服务端的值：毫秒的项换回毫秒，其余原样。传输单位不变。 */
function toWireValue(item: EditingItem, draft: string): string {
  if (isMilliseconds(item.unit)) return secondsToMsText(draft)
  return draft
}

export function ConfigItemsTable({
  items,
  pendingRestart,
}: {
  items: ConfigItem[]
  pendingRestart: boolean
}) {
  const { t, i18n } = useTranslation()
  const language = durationLanguage(i18n.language)
  const setConfig = useSetConfig()
  const hasRequireApiKey = items.some(
    (item) => item.key === 'REQUIRE_API_KEY'
  )
  const gatewayKey = useGatewayApiKey(hasRequireApiKey)
  const setGatewayKey = useSetGatewayApiKey()
  const generateGatewayKey = useGenerateGatewayApiKey()
  // 服务端只存哈希：Get 只回 configured，api_key 恒空。完整 KEY 只在本次保存成功后
  // 于本会话界面显示一次（justSavedApiKey），刷新即不再回显。
  const [justSavedApiKey, setJustSavedApiKey] = useState('')
  const apiKeyConfigured =
    gatewayKey.data?.configured === true || justSavedApiKey !== ''
  const [apiDialogOpen, setApiDialogOpen] = useState(false)
  const [apiDraft, setApiDraft] = useState('')
  const [apiProblem, setApiProblem] = useState<string | null>(null)
  const [apiBusy, setApiBusy] = useState(false)
  const [enableAfterApiKey, setEnableAfterApiKey] = useState(false)
  const [editing, setEditing] = useState<EditingItem | null>(null)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState<ValueProblem | null>(null)
  const [busy, setBusy] = useState(false)

  const booleanLabels: BooleanLabels = {
    on: t('configPage.booleanOn'),
    off: t('configPage.booleanOff'),
  }

  const save = async (key: string, value: string, clear: boolean) => {
    setBusy(true)
    try {
      const result = await setConfig.mutateAsync({ key, value, clear })
      setEditing(null)
      if (result.message) toast.success(result.message)
    } catch {
      // 失败时 api 层已经报过了。弹窗留着，用户还要改。
    } finally {
      setBusy(false)
    }
  }

  const closeApiDialog = () => {
    setApiDialogOpen(false)
    setApiDraft('')
    setApiProblem(null)
    setEnableAfterApiKey(false)
  }

  const openApiDialog = (enableAfterSave: boolean) => {
    setApiDraft('')
    setApiProblem(null)
    setEnableAfterApiKey(enableAfterSave)
    setApiDialogOpen(true)
  }

  const saveApiKey = async () => {
    const value = apiDraft.trim()
    if (!value) {
      setApiProblem(t('configPage.apiKeyEmpty'))
      return
    }
    setApiProblem(null)
    setApiBusy(true)
    try {
      await setGatewayKey.mutateAsync({ apiKey: value })
      setJustSavedApiKey(value)
      setApiDraft('')
      const enable = enableAfterApiKey
      setApiDialogOpen(false)
      setApiProblem(null)
      setEnableAfterApiKey(false)
      if (enable) {
        await setConfig.mutateAsync({
          key: 'REQUIRE_API_KEY',
          value: 'true',
          clear: false,
        })
      }
    } catch {
      // 错误 toast 已在 api 层报过；弹框留着，用户改完还能再存。
    } finally {
      setApiBusy(false)
    }
  }

  const generateApiKey = async () => {
    try {
      const result = await generateGatewayKey.mutateAsync()
      setApiDraft(result.apiKey)
      setApiProblem(null)
    } catch {
      // api 层已报错。
    }
  }

  const copyApiKey = async () => {
    if (!justSavedApiKey) return
    try {
      await navigator.clipboard.writeText(justSavedApiKey)
      toast.success(t('configPage.apiKeyCopied'))
    } catch {
      toast.error(t('configPage.apiKeyCopyFailed'))
    }
  }

  const onRequireApiKeyChange = (next: boolean) => {
    if (!next) {
      void setConfig
        .mutateAsync({ key: 'REQUIRE_API_KEY', value: 'false', clear: false })
        .catch(() => {})
      return
    }
    if (apiKeyConfigured) {
      void setConfig
        .mutateAsync({ key: 'REQUIRE_API_KEY', value: 'true', clear: false })
        .catch(() => {})
      return
    }
    openApiDialog(true)
  }

  const renderApiKeyRow = (requireItem: ConfigItem) => {
    const warn = requireItem.value === 'true' && !apiKeyConfigured
    return (
      <TableRow key={`${requireItem.key}:api-key`}>
        <TableCell>
          <div className='grid gap-0.5'>
            <span className='font-medium'>{t('configPage.apiKey')}</span>
            <span className='text-xs text-muted-foreground'>
              {t('configPage.apiKeyDescription')}
            </span>
            {gatewayKey.isSuccess && warn ? (
              <span className='text-xs text-amber-600 dark:text-amber-400'>
                {t('configPage.apiKeyWarning')}
              </span>
            ) : null}
          </div>
        </TableCell>
        <TableCell>
          {gatewayKey.isSuccess ? (
            justSavedApiKey ? (
              <div className='flex items-center gap-2'>
                <span className='font-mono text-xs break-all'>{justSavedApiKey}</span>
                <Button
                  variant='ghost'
                  size='sm'
                  aria-label={t('configPage.apiKeyCopy')}
                  title={t('configPage.apiKeyCopy')}
                  onClick={() => void copyApiKey()}
                >
                  <Copy />
                </Button>
              </div>
            ) : apiKeyConfigured ? (
              <span className='text-xs'>{t('configPage.apiKeyConfigured')}</span>
            ) : (
              <span className='text-xs'>{t('configPage.notSet')}</span>
            )
          ) : gatewayKey.isPending ? (
            <span className='text-xs'>…</span>
          ) : (
            <span className='text-xs'>—</span>
          )}
        </TableCell>
        <TableCell>
          {gatewayKey.isSuccess ? (
            <Badge variant='outline'>
              {t(
                apiKeyConfigured
                  ? 'configPage.apiKeyConfigured'
                  : 'configPage.notSet'
              )}
            </Badge>
          ) : (
            <Badge variant='outline'>{t('configPage.unknown')}</Badge>
          )}
        </TableCell>
        <TableActionCell>
          <Button
            variant='outline'
            size='sm'
            onClick={() => openApiDialog(false)}
          >
            {t(
              apiKeyConfigured
                ? 'configPage.apiKeyEdit'
                : 'configPage.apiKeyFill'
            )}
          </Button>
        </TableActionCell>
      </TableRow>
    )
  }

  const renderItemRow = (item: ConfigItem) => (
    <Fragment key={item.key}>
      <TableRow key={item.key}>
      <TableCell>
        <div className='grid gap-0.5'>
          <span className='flex items-center gap-1.5'>
            <span className='font-medium' title={item.key}>
              {itemTitle(item) || t('configPage.unknown')}
            </span>
            {item.beta ? (
              <Badge variant='outline' className='text-[10px]'>
                {t('configPage.beta')}
              </Badge>
            ) : null}
          </span>
          {itemDescription(item) ? (
            <span className='text-xs text-muted-foreground'>
              {itemDescription(item)}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell>
        {item.secret ? (
          <span className='text-xs'>
            {t(hasValue(item) ? 'configPage.set' : 'configPage.notSet')}
          </span>
        ) : (
          <span className='font-mono text-xs'>
            {displayText(item.value, item.kind, item.unit, booleanLabels, language)}
          </span>
        )}
        {item.fallback && item.fallback !== item.value ? (
          <div className='text-xs text-muted-foreground'>
            {t('configPage.fallback', {
              value: displayText(
                item.fallback,
                item.kind,
                item.unit,
                booleanLabels,
                language
              ),
            })}
          </div>
        ) : null}
        {item.overrideValue && item.overrideValue !== item.value ? (
          <div className='text-xs text-muted-foreground'>
            {t('configPage.override', {
              value: displayText(
                item.overrideValue,
                item.kind,
                item.unit,
                booleanLabels,
                language
              ),
            })}
          </div>
        ) : null}
      </TableCell>
      <TableCell>
        <Badge
          variant='outline'
          title={sourceKey(item.source) ? undefined : item.source || undefined}
        >
          {sourceKey(item.source)
            ? t(sourceKey(item.source)!)
            : t('configPage.unknown')}
        </Badge>
      </TableCell>
      <TableActionCell>
        {item.key === 'REQUIRE_API_KEY' ? (
          <Switch
            checked={item.value === 'true'}
            disabled={setConfig.isPending}
            aria-label={itemTitle(item) || item.key}
            onCheckedChange={onRequireApiKeyChange}
          />
        ) : (
          <div className='flex justify-center gap-2'>
            <Button
              variant='outline'
              size='sm'
              onClick={() => {
                setEditing({
                  key: item.key,
                  title: itemTitle(item) || t('configPage.unknown'),
                  description: item.description,
                  secret: item.secret,
                  kind: item.kind,
                  unit: item.unit,
                  hasMin: item.hasMin,
                  minValue: item.minValue,
                  hasMax: item.hasMax,
                  maxValue: item.maxValue,
                })
                setDraft(initialDraft(item))
                setProblem(null)
              }}
            >
              <Save />
              {t('configPage.edit')}
            </Button>
            {item.source === 'database' ||
            (item.overrideValue && item.overrideValue !== '') ? (
              <Button
                variant='ghost'
                size='sm'
                disabled={busy}
                onClick={() => void save(item.key, '', true)}
              >
                <RotateCcw />
                {t('configPage.reset')}
              </Button>
            ) : null}
          </div>
        )}
      </TableActionCell>
      </TableRow>
      {item.key === 'REQUIRE_API_KEY' ? renderApiKeyRow(item) : null}
    </Fragment>
  )

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('configPage.setting')}</TableHead>
            <TableHead>{t('configPage.currentValue')}</TableHead>
            <TableHead>{t('configPage.source')}</TableHead>
            <TableActionHead>
              {t('configPage.actions')}
            </TableActionHead>
          </TableRow>
        </TableHeader>
        <TableBody>{items.map((item) => renderItemRow(item))}</TableBody>
      </Table>

      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className='flex items-center gap-2' title={editing?.key}>
              {editing?.secret ? <KeyRound className='size-4' /> : null}
              {editing?.title ?? t('configPage.editTitle')}
            </DialogTitle>
            <DialogDescription>{editing?.description ?? ''}</DialogDescription>
          </DialogHeader>
          {editing ? (
            <ConfigValueField
              item={editing}
              value={draft}
              problem={problem}
              onChange={(next) => {
                setDraft(next)
                setProblem(null)
              }}
            />
          ) : null}
          <p className='text-xs text-muted-foreground'>
            {editing?.secret
              ? t('configPage.secretHint')
              : pendingRestart
                ? t('configPage.secretRestartHint')
                : t('configPage.liveHint')}
          </p>
          <DialogFooter>
            <Button
              variant='outline'
              onClick={() => setEditing(null)}
              disabled={busy}
            >
              {t('configPage.cancel')}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                if (!editing) return
                if (editing.secret && draft.trim() === '') {
                  toast(t('configPage.keepSecret'), {
                    description: t('configPage.keepSecretHint'),
                  })
                  setEditing(null)
                  return
                }
                const found = validateDraft(editing, draft)
                if (found) {
                  setProblem(found)
                  return
                }
                setProblem(null)
                void save(editing.key, toWireValue(editing, draft), false)
              }}
            >
              {t('configPage.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={apiDialogOpen}
        onOpenChange={(open) => {
          if (!open) closeApiDialog()
          else setApiDialogOpen(true)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('configPage.apiKey')}</DialogTitle>
            <DialogDescription>
              {t('configPage.apiKeyDialogDescription')}
            </DialogDescription>
          </DialogHeader>
          <div className='grid gap-2'>
            <div className='flex gap-2'>
              <Input
                aria-label={t('configPage.apiKey')}
                aria-invalid={apiProblem ? 'true' : undefined}
                className='font-mono text-sm'
                value={apiDraft}
                onChange={(event) => {
                  setApiDraft(event.target.value)
                  setApiProblem(null)
                }}
              />
              <Button
                type='button'
                variant='outline'
                disabled={generateGatewayKey.isPending || apiBusy}
                onClick={() => void generateApiKey()}
              >
                {t('configPage.apiKeyGenerate')}
              </Button>
            </div>
            {apiProblem ? (
              <p className='text-sm text-destructive'>{apiProblem}</p>
            ) : null}
            <p className='text-xs text-muted-foreground'>
              {t('configPage.apiKeyGenerateHint')}
            </p>
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              disabled={apiBusy}
              onClick={closeApiDialog}
            >
              {t('configPage.cancel')}
            </Button>
            <Button disabled={apiBusy} onClick={() => void saveApiKey()}>
              {t('configPage.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
