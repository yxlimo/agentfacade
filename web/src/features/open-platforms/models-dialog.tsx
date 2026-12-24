import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus } from 'lucide-react'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
import { ExpandableRow } from '@/components/expandable-row'
import {
  LevelsField,
  splitLevels,
} from '@/components/model-levels-field'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useCatalogModels } from '@/features/models/catalog-api'
import { describeErrorText } from '@/lib/errors'
import type { ModelBilling } from '@/gen/agentfacade/admin/v1/admin_pb'
import { billingLine } from './model-billing'
import {
  useDeleteModelOverride,
  useModelOverrides,
  useSetModelOverrides,
} from './api'
import {
  BILLING_CURRENCIES,
  changedFields,
  dropOverride,
  idChanged,
  listProblems,
  modelRows,
  newRow,
  overrideFieldOf,
  overridesFromRows,
  touchField,
  withId,
  type EditableText,
  type ModelRow,
  type ProblemField,
  type ThinkingMode,
  type TriState,
} from './model-overrides'

/**
 * 弹窗里那两份数据的四档：还在加载、取不到（带原因）、到手。
 *
 * 两份都要到手才能改：只拿到目录的话，人工那部分里哪些格是改过的就说不准，
 * 保存会把它们一起抹掉。
 */
type ModelData =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready' }

/**
 * 「自定义模型」弹窗：一次改一条。
 *
 * 上面那个下拉里列着这个平台现有的全部模型（目录里原有的与人工加的都在，
 * 落过自定义的那几条带「已改」），选一条、下面只摆它那一套格子。点「新增模型」
 * 换成手填一个 id，填成下拉里已有的那条等于选它，不另造一行。
 *
 * 保存只发当前这一条：SetModelOverrides 按 id 覆盖，没发来的条目原封不动。
 * 一格都没改（id 也没改）就不发请求 —— 判据是 `changedFields` 与 `idChanged`。
 */
export function PlatformModelsDialog({
  open,
  platform,
  onOpenChange,
}: {
  open: boolean
  platform: Upstream
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const platformId = platform.id
  // 关着的时候不取：弹窗是常驻组件，不该在后台发请求。
  const catalog = useCatalogModels(open ? platformId : '', platform.state)
  const overrides = useModelOverrides(open ? platformId : '')
  const save = useSetModelOverrides()
  const remove = useDeleteModelOverride()
  /** 弹窗里的那几条。`null` 表示还没从服务端那两份摆出来。 */
  const [rows, setRows] = useState<ModelRow[] | null>(null)
  /**
   * 刚进来时的那一份，按行的键记。
   *
   * 保存前跟它逐格比：一格都没差就不发请求。它不跟着编辑走 —— 编辑改的是
   * `rows`，这一份留着当基准。
   */
  const [pristine, setPristine] = useState<Record<string, ModelRow>>({})
  /** 现在改的是哪一条（`ModelRow.key`）。 */
  const [selected, setSelected] = useState('')
  /**
   * 手填那一格的原文。
   *
   * 不直接读选中的那一行的 id：用户敲到一半的 id 还不是任何一条模型，写进行里
   * 就等于当场多出一条、还会在下拉里冒出来。敲完了（保存时）才算。
   */
  const [idText, setIdText] = useState('')
  /**
   * 这一轮开窗里已经因为「目录里没这条」重取过的 id。
   *
   * 档位只听目录的：要摆的那几档从目录现取。目录里压根没这个模型时（人工加的
   * 一条，或者目录还是上次那份），就重取一次；一个 id 只取一次，不跟着渲染转圈。
   */
  const refetched = useRef<Set<string>>(new Set())

  useEffect(() => {
    // 每次打开都从服务端那两份重新摆：上一次改到一半关掉的不留着。
    // mutation 的对象每次渲染都是新的，所以只看 open。
    if (open) {
      save.reset()
      remove.reset()
    }
    setRows(null)
    setPristine({})
    setSelected('')
    setIdText('')
    refetched.current.clear()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open || rows !== null) return
    if (catalog.data === undefined || overrides.data === undefined) return
    // 摆一次：之后的改动都在 rows 里，后台重取回来了也不动它。
    const built = modelRows(catalog.data.models, overrides.data.overrides)
    // 一条也没有：摆一行空的，直接敲 id 就能加，不用先点「新增模型」。
    const list = built.length > 0 ? built : [newRow()]
    setRows(list)
    setPristine(Object.fromEntries(list.map((row) => [row.key, row])))
    setSelected(list[0].key)
    setIdText(list[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rows, catalog.data, overrides.data])

  /**
   * 要摆档位、而目录里没有这一行这个模型：重取一次目录。
   *
   * 上面那个 effect 只看 catalog.data 换来摆行，这里看的则是「这一行要的档位目录
   * 里没有」—— 不拿行上存的文本完事。一个 id 一次开窗只取一次。
   */
  useEffect(() => {
    if (!open) return
    const target = (rows ?? []).find((item) => item.key === selected)
    if (!target || target.thinking !== 'levels') return
    const id = target.id.trim()
    const known = (catalog.data?.models ?? []).some((item) => item.id === id)
    if (id === '' || known || refetched.current.has(id)) return
    refetched.current.add(id)
    void catalog.refetch()
  }, [open, rows, selected, catalog])

  const data: ModelData =
    catalog.isPending || overrides.isPending
      ? { status: 'loading' }
      : catalog.isError
        ? {
            status: 'failed',
            message: t('openPlatforms.catalogError', {
              message: describeErrorText(catalog.error, t),
            }),
          }
        : overrides.isError
          ? {
              status: 'failed',
              message: t('openPlatforms.overridesError', {
                message: describeErrorText(overrides.error, t),
              }),
            }
          : { status: 'ready' }

  const list = rows ?? []
  /** 目录里现在这份（每次渲染现成的那份，不存副本）。 */
  const catalogModels = catalog.data?.models ?? []
  /** 这个平台配了哪些协议 base：模型协议那一格只能从这里选（外加「跟随默认」）。 */
  const protocolOptions = Object.keys(platform.bases ?? {})
  /**
   * 目录里那条模型报的档位。
   *
   * 每次现取：不把这个列表写进这一行的文本当成唯一来源 —— 目录里那份才是真的，
   * 一旦目录改了（或者这一行换了模型），摆出来的就是新的。
   */
  const levelsOf = (id: string): string[] =>
    catalogModels.find((item) => item.id === id.trim())?.effortOptions ?? []
  /**
   * 目录里那条模型报的计费（上游自己在 /models 里报的那份）。
   *
   * 跟下面「倍率」那一格的人工覆盖值是两回事：这一份只读，改了也不发请求。
   */
  const billingOf = (id: string): ModelBilling | undefined =>
    catalogModels.find((item) => item.id === id.trim())?.billing
  const index = list.findIndex((row) => row.key === selected)
  const row = index >= 0 ? list[index] : undefined
  /** 选中的这一条刚进来时的样子：保存前跟它比。 */
  const base = row ? pristine[row.key] : undefined
  /** 下拉里列着的那几条：有 id 的那些。刚敲出来还没填 id 的那一行不在里面。 */
  const listed = list.filter((item) => item.id.trim() !== '')
  /** 现在是「从列表里选一条」还是「手填一个新 id」：选中的那条还没有 id 就是手填。 */
  const picking = row !== undefined && row.id.trim() !== ''
  /**
   * 这一条要存成什么。
   *
   * id 跟刚进来时不一样，就是「照这条再建一条」：`withId` 把现在看得见的那几格
   * 写成这一条自己的值，原来那条人工条目不再跟着走。
   */
  const draft =
    row && base && idText.trim() !== base.id.trim()
      ? withId(row, idText, base)
      : row
  // 校验拿 `draft` 去：id 敲到一半也要先说清，别等保存了才报。
  const checking = draft
    ? list.map((item, at) => (at === index ? draft : item))
    : list
  const problems = draft
    ? listProblems(checking).filter((problem) =>
        problem.rowIndexes.includes(index)
      )
    : []
  // 每一格该指向哪一条错误。
  const problemIds = new Map<ProblemField, string>()
  problems.forEach((problem, at) => {
    problemIds.set(problem.field, `model-problem-${at}`)
  })
  /** 有没有改动：id 或那几格有一处不一样，保存才有意义。 */
  const dirty =
    draft !== undefined &&
    base !== undefined &&
    (idChanged(draft, base) || changedFields(draft, base).length > 0)
  const saving = save.isPending
  const removing = remove.isPending
  const saveDisabled =
    data.status !== 'ready' ||
    draft === undefined ||
    problems.length > 0 ||
    saving ||
    removing ||
    !dirty
  // 库里有这一条人工条目，或者是刚敲出来的新的一条：前一种发删除请求，后一种
  // 只把界面这一行拿掉。
  const removable =
    row !== undefined &&
    base !== undefined &&
    (base.saved !== undefined || row.added)

  /** 改的那几格都写在选中的这一行上（不是按列表下标找：选中的那条换了位置也不串）。 */
  const patch = (change: (target: ModelRow) => ModelRow) =>
    setRows((prev) =>
      (prev ?? []).map((item) => (item.key === selected ? change(item) : item))
    )

  /** 选中一条：id 那一格跟着换成它的 id。 */
  const pick = (key: string) => {
    const target = list.find((item) => item.key === key)
    setSelected(key)
    setIdText(target?.id ?? '')
    // 刚敲出来又换走的空行：它只因为要加一条才在，别留着占位置。
    setRows((prev) =>
      (prev ?? []).filter((item) => item.key === key || item.id.trim() !== '')
    )
  }

  const patchText = (field: EditableText, value: string) =>
    patch((target) => ({
      ...target,
      text: { ...target.text, [field]: value },
      // 计费那几格归到「计费」那一格：它们是一个说法，写下去是一组。
      touched: touchField(target.touched, overrideFieldOf(field)),
    }))

  const patchToolCall = (value: TriState) =>
    patch((target) => ({
      ...target,
      toolCall: value,
      touched: touchField(target.touched, 'toolCall'),
    }))

  /** 改「协议」那一格：空串 = 跟随平台默认协议。 */
  const patchProtocol = (value: string) =>
    patch((target) => ({
      ...target,
      protocol: value,
      touched: touchField(target.touched, 'protocol'),
    }))

  /**
   * 改「是否支持 thinking」那一格。
   *
   * 选到「档位可选」时要把档位摆出来：那几档现从目录里按 id 取（`levelsOf`），
   * 不拿这一行上一回留下的那串文本 —— 目录里没报档位才用这一行自己的（人工写在
   * 自定义条目里的那几档）。
   */
  const patchThinking = (value: ThinkingMode) =>
    patch((target) => {
      const fromCatalog = levelsOf(target.id)
      const tiers =
        fromCatalog.length > 0
          ? fromCatalog
          : splitLevels(target.text.effortOptions)
      return {
        ...target,
        thinking: value,
        text:
          value === 'levels'
            ? { ...target.text, effortOptions: tiers.join(', ') }
            : target.text,
        touched: touchField(target.touched, 'thinking'),
      }
    })

  /** 勾上 / 去掉一档：`levels` 就是新的那几档，按摆出来的顺序排好再写进去。 */
  const patchEfforts = (levels: string[]) =>
    patch((target) => ({
      ...target,
      text: { ...target.text, effortOptions: levels.join(', ') },
      touched: touchField(target.touched, 'thinking'),
    }))

  /** 改币种（CNY / USD / 积分，同一个价换币种就是另一个数）。 */
  const patchBillingCurrency = (value: string) =>
    patch((target) => ({
      ...target,
      billingCurrency: value,
      touched: touchField(target.touched, 'billing'),
    }))

  /**
   * 改 id 那一格。
   *
   * 敲成现有某个模型的 id（不是选中这条）就转到那一条去；敲成别的，就把字先留在
   * 这一格上 —— 保存时才算成新的一条（字段照现在这条复制）。
   */
  const patchId = (value: string) => {
    const hit = list.find(
      (item) =>
        item.key !== selected &&
        item.id.trim() !== '' &&
        item.id.trim() === value.trim()
    )
    if (hit) {
      pick(hit.key)
      return
    }
    setIdText(value)
  }

  const addModel = () => {
    // 已经有一条等着填 id 的：转到那一条，不叠出第二条空行。
    const blank = list.find((item) => item.id.trim() === '')
    if (blank) {
      pick(blank.key)
      return
    }
    const fresh = newRow()
    setRows((prev) => [...(prev ?? []), fresh])
    setPristine((prev) => ({ ...prev, [fresh.key]: fresh }))
    setSelected(fresh.key)
    setIdText('')
  }

  const removeModel = () => {
    if (!row || !base) return
    const models = catalog.data?.models ?? []
    const apply = () => {
      const next = list.flatMap((item) =>
        item.key === row.key ? dropOverride(item, models) : item
      )
      setRows(next)
      setPristine((prev) => {
        const copy = { ...prev }
        delete copy[row.key]
        // 目录里本来就有的那一条：回到目录那份值，它就是新的基准。
        const reverted = next.find((item) => item.key === row.key)
        if (reverted) copy[row.key] = reverted
        return copy
      })
      // 删完选中前一条（没有就第一条）：不留一个空的编辑区。
      const target = next[Math.max(0, index - 1)] ?? next[0]
      setSelected(target?.key ?? '')
      setIdText(target?.id ?? '')
    }
    // 库里本来没有这一条：这是界面上刚敲出来的，不用问服务端。
    if (base.saved === undefined) {
      apply()
      return
    }
    remove.mutate({ platformId, modelId: base.id }, { onSuccess: apply })
  }

  const submit = () => {
    if (!draft) return
    save.mutate(
      { platformId, overrides: overridesFromRows([draft]) },
      { onSuccess: () => onOpenChange(false) }
    )
  }

  const error = save.error ?? remove.error

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-2xl'>
        <DialogHeader>
          <DialogTitle>
            {t('openPlatforms.modelsDialogTitle', {
              name: platform.label || platform.id,
            })}
          </DialogTitle>
          <DialogDescription>
            {t('openPlatforms.modelsDialogDescription')}
          </DialogDescription>
        </DialogHeader>

        {data.status === 'loading' ? (
          <p className='py-8 text-center text-sm text-muted-foreground'>
            {t('openPlatforms.modelsLoading')}
          </p>
        ) : data.status === 'failed' ? (
          <div className='grid justify-items-center gap-2 py-8'>
            <p role='alert' className='text-sm text-destructive'>
              {data.message}
            </p>
            <Button
              size='sm'
              variant='outline'
              onClick={() => {
                void catalog.refetch()
                void overrides.refetch()
              }}
            >
              {t('openPlatforms.retry')}
            </Button>
          </div>
        ) : (
          <div className='grid gap-3'>
            <div className='grid gap-1'>
              <div className='flex items-baseline gap-2'>
                <Label
                  htmlFor='model-id'
                  className="after:ms-0.5 after:text-destructive after:content-['*']"
                >
                  {t('openPlatforms.modelIdLabel')}
                </Label>
                <span className='text-xs text-muted-foreground'>
                  {t('openPlatforms.modelListedCount', { count: listed.length })}
                </span>
              </div>
              <div className='flex items-center gap-2'>
                {picking ? (
                  <Select value={selected} onValueChange={pick}>
                    <SelectTrigger
                      id='model-id'
                      aria-label={t('openPlatforms.modelIdLabel')}
                      aria-invalid={problemIds.has('id') ? true : undefined}
                      aria-describedby={problemIds.get('id')}
                      className='w-72 font-mono text-sm'
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {listed.map((item) => (
                        <SelectItem
                          key={item.key}
                          value={item.key}
                          aria-label={item.id}
                          className='font-mono text-sm'
                        >
                          {item.id}
                          {pristine[item.key]?.saved !== undefined ? (
                            <span
                              aria-hidden='true'
                              className='text-xs text-muted-foreground'
                            >
                              {t('openPlatforms.rowChanged')}
                            </span>
                          ) : null}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id='model-id'
                    className='w-72 font-mono text-sm'
                    placeholder={t('openPlatforms.newModelIdPlaceholder')}
                    aria-invalid={problemIds.has('id') ? true : undefined}
                    aria-describedby={problemIds.get('id')}
                    value={idText}
                    onChange={(event) => patchId(event.target.value)}
                  />
                )}
                <Button size='sm' variant='outline' onClick={addModel}>
                  <Plus />
                  {t('openPlatforms.addModel')}
                </Button>
                {removable ? (
                  <Button
                    size='sm'
                    variant='outline'
                    className='text-destructive'
                    aria-label={t('openPlatforms.deleteModel', {
                      id: base?.id || row?.id || '',
                    })}
                    disabled={removing}
                    onClick={removeModel}
                  >
                    {t('openPlatforms.delete')}
                  </Button>
                ) : null}
              </div>
              {picking ? null : (
                <p className='text-xs text-muted-foreground'>
                  {t('openPlatforms.newModelHint')}
                </p>
              )}
            </div>

            {row && base ? (
              // 换一条模型就重挂一遍：展开的那一块（计费）回到默认收起。
              <ModelFields
                key={row.key}
                row={row}
                billing={billingOf(draft?.id ?? row.id)}
                problemId={(field) => problemIds.get(field)}
                onChangeText={patchText}
                onChangeToolCall={patchToolCall}
                protocolOptions={protocolOptions}
                platformDefaultProtocol={platform.defaultProtocol ?? ''}
                onChangeProtocol={patchProtocol}
                onChangeThinking={patchThinking}
                onChangeEfforts={patchEfforts}
                onChangeBillingCurrency={patchBillingCurrency}
              />
            ) : (
              <p className='py-6 text-center text-sm text-muted-foreground'>
                {t('openPlatforms.noCatalogModels')}
              </p>
            )}

            {problems.length > 0 ? (
              <ul role='alert' className='grid gap-0.5 text-sm text-destructive'>
                {problems.map((problem, at) => (
                  <li key={problem.text} id={`model-problem-${at}`}>
                    {problem.text}
                  </li>
                ))}
              </ul>
            ) : null}

            {error ? (
              <p role='alert' className='text-sm text-destructive'>
                {describeErrorText(error, t)}
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          {/* 没改动就不发请求：说一句，别让人对着一个灰按钮猜。 */}
          {data.status === 'ready' && !dirty ? (
            <p className='me-auto text-xs text-muted-foreground'>
              {t('openPlatforms.noChanges')}
            </p>
          ) : null}
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('openPlatforms.cancel')}
          </Button>
          <Button disabled={saveDisabled} onClick={submit}>
            {t('openPlatforms.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 选中那一条的几格。 */
function ModelFields({
  row,
  billing,
  problemId,
  protocolOptions,
  platformDefaultProtocol,
  onChangeText,
  onChangeToolCall,
  onChangeProtocol,
  onChangeThinking,
  onChangeEfforts,
  onChangeBillingCurrency,
}: {
  row: ModelRow
  /** 生效的计费（人写了就是人的）。写不成一句话就什么都不摆（见 billingLine）。 */
  billing: ModelBilling | undefined
  /** 这一格的错误在界面上的位置：传给 aria-describedby。 */
  problemId: (field: ProblemField) => string | undefined
  /** 平台已配置的协议 key（来自平台 bases）：协议那一格的可选项。 */
  protocolOptions: string[]
  /** 平台默认协议名（摆「跟随平台默认」时带上它）；空 = 平台没报默认。 */
  platformDefaultProtocol: string
  onChangeText: (field: EditableText, value: string) => void
  onChangeToolCall: (value: TriState) => void
  onChangeProtocol: (value: string) => void
  onChangeThinking: (value: ThinkingMode) => void
  onChangeEfforts: (levels: string[]) => void
  onChangeBillingCurrency: (value: string) => void
}) {
  const { t } = useTranslation()
  // 哪几格现在有毛病：标红并指到下面那句话。
  const contextProblem = problemId('contextWindow')
  const outputProblem = problemId('maxOutputTokens')
  const effortProblem = problemId('effortOptions')
  /** 生效那份计费，一行；写不出来时是 `null`。 */
  const billingText = billingLine(billing)

  /** 现在选着的档位（原文就是逗号分隔的那一串）。 */
  const picked = splitLevels(row.text.effortOptions)
  return (
    <div className='grid gap-2 rounded-md border p-3'>

      <div className='grid gap-2 sm:grid-cols-2'>
        <div className='grid gap-1'>
          <Label htmlFor='model-display-name'>
            {t('openPlatforms.displayNameLabel')}
          </Label>
          <Input
            id='model-display-name'
            value={row.text.displayName}
            onChange={(event) =>
              onChangeText('displayName', event.target.value)
            }
          />
        </div>
        <div className='grid gap-1'>
          <Label htmlFor='model-context'>
            {t('openPlatforms.contextLabel')}
          </Label>
          <Input
            id='model-context'
            inputMode='numeric'
            aria-invalid={contextProblem ? true : undefined}
            aria-describedby={contextProblem}
            value={row.text.contextWindow}
            onChange={(event) =>
              onChangeText('contextWindow', event.target.value)
            }
          />
        </div>
        <div className='grid gap-1'>
          <Label htmlFor='model-output'>
            {t('openPlatforms.maxOutputLabel')}
          </Label>
          <Input
            id='model-output'
            inputMode='numeric'
            aria-invalid={outputProblem ? true : undefined}
            aria-describedby={outputProblem}
            value={row.text.maxOutputTokens}
            onChange={(event) =>
              onChangeText('maxOutputTokens', event.target.value)
            }
          />
        </div>
      </div>

      {/* 计费上面：thinking / 档位 一行，Tool Call 在 thinking 下面一行。 */}
      <div className='grid gap-2 sm:grid-cols-2'>
        <div className='grid gap-1'>
          <Label htmlFor='model-thinking'>
            {t('openPlatforms.thinkingLabel')}
          </Label>
          <Select
            // `unset`（人工新填的一条，目录里没有它）摆成「不支持 thinking」：
            // 没动过就不写进人工条目，用户选了才真写下去。
            value={row.thinking === 'unset' ? 'none' : row.thinking}
            onValueChange={(value) =>
              onChangeThinking(value as ThinkingMode)
            }
          >
            <SelectTrigger
              id='model-thinking'
              aria-label={t('openPlatforms.thinkingLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='none'>
                {t('openPlatforms.thinkingNone')}
              </SelectItem>
              <SelectItem value='fixed'>
                {t('openPlatforms.thinkingFixed')}
              </SelectItem>
              <SelectItem value='levels'>
                {t('openPlatforms.thinkingLevels')}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className='grid gap-1'>
          <Label htmlFor='model-effort-levels'>
            {t('openPlatforms.levelsLabel')}
          </Label>
          <LevelsField
            picked={picked}
            disabled={row.thinking !== 'levels'}
            problemId={effortProblem}
            onChange={onChangeEfforts}
          />
        </div>
        <div className='grid gap-1'>
          <Label htmlFor='model-tool-call'>
            {t('openPlatforms.toolCallLabel')}
          </Label>
          <Select
            value={row.toolCall}
            onValueChange={(value) => onChangeToolCall(value as TriState)}
          >
            <SelectTrigger
              id='model-tool-call'
              aria-label={t('openPlatforms.toolCallLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='inherit'>
                {t('openPlatforms.inherit')}
              </SelectItem>
              <SelectItem value='yes'>{t('openPlatforms.yes')}</SelectItem>
              <SelectItem value='no'>{t('openPlatforms.no')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className='grid gap-1'>
          <Label htmlFor='model-protocol'>
            {t('openPlatforms.protocolLabel')}
          </Label>
          <Select
            value={row.protocol === '' ? '__default__' : row.protocol}
            onValueChange={(value) =>
              onChangeProtocol(value === '__default__' ? '' : value)
            }
          >
            <SelectTrigger
              id='model-protocol'
              aria-label={t('openPlatforms.protocolLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='__default__'>
                {platformDefaultProtocol
                  ? t('openPlatforms.protocolDefaultNamed', {
                      protocol: platformDefaultProtocol,
                    })
                  : t('openPlatforms.protocolDefault')}
              </SelectItem>
              {protocolOptions.map((key) => (
                <SelectItem key={key} value={key}>
                  {key}
                </SelectItem>
              ))}
              {row.protocol &&
              row.protocol !== '' &&
              !protocolOptions.includes(row.protocol) ? (
                <SelectItem value={row.protocol}>{row.protocol}</SelectItem>
              ) : null}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/*
        生效的那份只读摆出来：人写了就是人的，没写就是上游报的。上游没报时这一行
        不摆，但下面那块计费照旧能填 —— 那正是最需要人填的时候。
      */}
      {billingText === null ? null : (
        <p className='text-sm text-muted-foreground'>
          <span className='me-1 text-xs'>
            {billing?.overridden
              ? t('openPlatforms.sourceManual')
              : t('openPlatforms.sourcePlatform')}
          </span>
          {billingText}
        </p>
      )}

      {/*
        计费那一块在最下面、默认收起：多数模型不动它，展开之后才填。展开时摆的是
        同一条人工计费里的全部格 —— 单价、缓存维持与倍率都能同时填，不再按方式
        二选一。
      */}
      <ExpandableRow
        id='model-billing'
        regionLabel={t('openPlatforms.billingModeLabel')}
        indicator='down'
        content={({ contentProps }) => (
          <div {...contentProps} className='grid gap-2 py-2'>
            <BillingFields
              row={row}
              problemId={problemId}
              onChangeText={onChangeText}
              onChangeCurrency={onChangeBillingCurrency}
            />
          </div>
        )}
        trigger={({ triggerProps, chevron }) => (
          <button
            type='button'
            {...triggerProps}
            className='flex w-full items-center gap-2 py-1 text-left text-sm font-medium hover:bg-accent'
          >
            {chevron}
            {t('openPlatforms.billingModeLabel')}
          </button>
        )}
      />
    </div>
  )
}

/**
 * 按 token 计费的那几个格。基数写进标签：这几个数都是每百万 token 的价。
 *
 * 缓存维持的单位多一个 /Hour：它是「每百万 token 每小时」的占用价。
 */
const PRICE_FIELDS: {
  field: EditableText
  label:
    | 'openPlatforms.billingInputLabel'
    | 'openPlatforms.billingOutputLabel'
    | 'openPlatforms.billingCacheReadLabel'
    | 'openPlatforms.billingCacheRetentionLabel'
}[] = [
  { field: 'billingInput', label: 'openPlatforms.billingInputLabel' },
  { field: 'billingOutput', label: 'openPlatforms.billingOutputLabel' },
  { field: 'billingCacheRead', label: 'openPlatforms.billingCacheReadLabel' },
  {
    field: 'billingCacheRetention',
    label: 'openPlatforms.billingCacheRetentionLabel',
  },
]

/**
 * 计费那一块：币种、四个单价与倍率同时摆着。
 *
 * 不再按「方式」二选一：这几格是同一条人工计费里能同时写下的值，填哪个就存哪个，
 * 空着的格不写（回到代码/上游那份值）。上游没报的时候这一块照样能填 —— 那正是
 * 最需要人填的时候。
 */
function BillingFields({
  row,
  problemId,
  onChangeText,
  onChangeCurrency,
}: {
  row: ModelRow
  problemId: (field: ProblemField) => string | undefined
  onChangeText: (field: EditableText, value: string) => void
  onChangeCurrency: (value: string) => void
}) {
  const { t } = useTranslation()
  /** 币种在界面上的写法：契约值是 CREDITS，面板上叫「积分」。 */
  const currencyLabel = (code: string): string =>
    code === 'CREDITS' ? t('openPlatforms.currencyCredits') : code
  return (
    <div className='grid gap-2'>
      <div className='grid gap-2 sm:grid-cols-3'>
        <div className='grid gap-1'>
          <Label htmlFor='model-billing-currency'>
            {t('openPlatforms.currencyLabel')}
          </Label>
          <Select value={row.billingCurrency} onValueChange={onChangeCurrency}>
            <SelectTrigger
              id='model-billing-currency'
              aria-label={t('openPlatforms.currencyLabel')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {BILLING_CURRENCIES.map((currency) => (
                <SelectItem key={currency} value={currency}>
                  {currencyLabel(currency)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {PRICE_FIELDS.map(({ field, label }) => (
          <div key={field} className='grid gap-1'>
            <Label htmlFor={`model-${field}`}>{t(label)}</Label>
            <Input
              id={`model-${field}`}
              inputMode='decimal'
              aria-invalid={problemId(field) ? true : undefined}
              aria-describedby={problemId(field)}
              value={row.text[field]}
              onChange={(event) => onChangeText(field, event.target.value)}
            />
          </div>
        ))}
        <div className='grid gap-1'>
          <Label htmlFor='model-billing-multiplier'>
            {t('openPlatforms.billingMultiplierLabel')}
          </Label>
          <Input
            id='model-billing-multiplier'
            inputMode='decimal'
            aria-invalid={problemId('billingMultiplier') ? true : undefined}
            aria-describedby={problemId('billingMultiplier')}
            value={row.text.billingMultiplier}
            onChange={(event) =>
              onChangeText('billingMultiplier', event.target.value)
            }
          />
        </div>
      </div>
    </div>
  )
}


/**
 * 平台卡片上那个入口。
 *
 * 所有平台都有这一份（模板平台的目录在代码里，也能被它补上）。它自己拿弹窗的
 * 开关，父组件不用记「现在开的是哪个平台」。
 */
export function PlatformModelsButton({
  platform,
  children,
  className,
}: {
  platform: Upstream
  /** 触发那一格的内容；不传就是默认的「自定义模型」按钮。 */
  children?: ReactNode
  className?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        size='sm'
        variant={children ? 'ghost' : 'outline'}
        className={className}
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
      >
        {children ?? t('openPlatforms.customModelsTitle')}
      </Button>
      <PlatformModelsDialog
        open={open}
        platform={platform}
        onOpenChange={setOpen}
      />
    </>
  )
}
