import type {
  CatalogModel,
  ModelOverride,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import { intFieldProblem, intFieldProblemText } from '@/lib/int-field'
import type { TriState } from '@/components/tri-state-select'
import i18n from '@/lib/i18n'
import { splitLevels } from '@/components/model-levels-field'

/**
 * 「自定义模型」弹窗的纯逻辑：行怎么摆出来、保存时发什么。
 *
 * 保存（SetModelOverrides）按 id 覆盖：发来的每一条同 id 的换掉、新 id 的加进
 * 来，没提到的条目原封不动 —— 删除走 DeleteModelOverride。弹窗一次只发当前在改
 * 的那一条，所以这里做两件事：
 *
 * 1. 每一行记着「这一轮改过哪几格」，发出去的时候只写改过的格：没改的格一写，
 *    代码/上游那份值就被固化成人工的了。
 * 2. 一行跟它刚进来时的那一份逐格比（`changedFields` / `idChanged`）：全等就是
 *    「没改动」，那一次保存不发请求。
 */

/**
 * 一行上能改的字段。
 *
 * 与契约里 ModelOverride 那几格基本一一对应，只差 `thinking`：它一格管着契约里
 * 的 `reasoning` 与 `effort_options` 两格 —— 面板上是一件事（这个模型支不支持
 * thinking、支不支持选档），写下去才是两格。
 */
export type OverrideField =
  | 'displayName'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'thinking'
  | 'toolCall'
  | 'credits'
  /** 计费那一块：币种、四个单价、倍率是同一件事，一起写。 */
  | 'billing'
  /** 这个模型强制走哪个协议（平台 bases 的 key）；空 = 跟随平台默认协议。 */
  | 'protocol'

/** 上面那几格，全部。 */
const ALL_FIELDS: OverrideField[] = [
  'displayName',
  'contextWindow',
  'maxOutputTokens',
  'thinking',
  'toolCall',
  'credits',
  'billing',
  'protocol',
]

/** 要发上去的一条人工条目：除了 id，只带写着值的那几格。 */
export type OverrideInput = {
  id: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  reasoning?: boolean
  toolCall?: boolean
  /** 没给这一格 = 没写；`levels` 空 = 这个模型明确不能选档。 */
  effortOptions?: { levels: string[] }
  credits?: number
  /**
   * 计费方式。没给 = 没写（沿用上游报的那份）；`none` = 明确不收费。
   *
   * 人写的这一格只在原有那条写着同一个方式时照抄：填了单价/倍率之后还照抄原来的
   * 方式，等于把新填的格作废。对不上就不写，由后端按填的格推断。
   */
  billingMode?: string
  /** token 模式的币种：CNY / USD / CREDITS（积分）。 */
  billingCurrency?: string
  billingInputPerMillion?: number
  billingOutputPerMillion?: number
  billingCacheReadPerMillion?: number
  /** 缓存维持单价（每百万 token）。与上面几格可以同时填。 */
  billingCacheRetentionPerMillion?: number
  billingMultiplier?: number
  /**
   * 这个模型强制走哪个协议（平台 bases 的 key，如 responses / messages）。
   * 没给 = 跟随平台默认协议；要清除人工值时靠整条替换时不带这一格。
   */
  protocol?: string
}

/** 能选的币种。与契约里那一格的取值范围一致：CREDITS 是积分。 */
export const BILLING_CURRENCIES = ['CNY', 'USD', 'CREDITS'] as const

/**
 * 计费那几个数字格。它们是同一块的一部分，写与比都按这一份。
 *
 * 单价、缓存维持与倍率不再按「方式」二选一：都能同时填，只填了哪个就写哪个。
 */
const BILLING_PRICE_TEXTS: EditableText[] = [
  'billingInput',
  'billingOutput',
  'billingCacheRead',
  'billingCacheRetention',
  'billingMultiplier',
]

/**
 * 一个文字格写到人工条目里的哪一格。
 *
 * 计费那几格（每百万 token 的单价、缓存维持与倍率）归到 `billing` 一格：它们
 * 是一个说法，只改一个也要把整块写下去。用一张穷尽的表而不是包含判断：多一个
 * 文字格时编译器会提醒这里也要想一下。
 */
const FIELD_OF_TEXT: Record<EditableText, OverrideField> = {
  displayName: 'displayName',
  contextWindow: 'contextWindow',
  maxOutputTokens: 'maxOutputTokens',
  credits: 'credits',
  billingInput: 'billing',
  billingOutput: 'billing',
  billingCacheRead: 'billing',
  billingCacheRetention: 'billing',
  billingMultiplier: 'billing',
}

export function overrideFieldOf(field: EditableText): OverrideField {
  return FIELD_OF_TEXT[field]
}

/**
 * 「是否支持 thinking」这一格的几态。
 *
 * 契约里这是两格（`reasoning` 与 `effort_options`），面板上是一件事：
 *
 * - `none`：不支持 thinking —— `reasoning: false`，档位就没意义了；
 * - `fixed`：支持 thinking，但不能选档 —— `reasoning: true` + 空的档位列表；
 * - `levels`：支持 thinking，档位可选 —— `reasoning: true` + 那几档。
 *
 * 上面三个就是下拉里那三项。`unset` 不是第四项：它是「目录里没这个模型、人工也
 * 没写过」时的那一格 —— 没来源可推，不拿任何一个值冒充，也不写进人工条目。界面上
 * 它摆成「不支持 thinking」，用户选了才真的写下去。
 */
export type ThinkingMode = 'unset' | 'none' | 'fixed' | 'levels'

/** 输入框里那几格：值都是原文。空着表示「不写这一格」；档位那一格的空写成
 * 什么由 `ThinkingMode` 说。 */
export type TextField =
  | 'displayName'
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'effortOptions'
  | 'credits'
  | 'billingInput'
  | 'billingOutput'
  | 'billingCacheRead'
  | 'billingCacheRetention'
  | 'billingMultiplier'

/**
 * 能自由填的那几格。档位那一格除外：它是「勾选已有的档位 + 自己加一档」，
 * 存下来是一串列表，不是一个普通输入框。
 */
export type EditableText = Exclude<TextField, 'effortOptions'>

/**
 * 三态的开关：`inherit` 是「用原来的值」—— 不写这一格，也就是不上人工值。
 *
 * 目录里那一条本来就带着布尔值，所以它的初值是 yes/no，不是 inherit。
 * 定义在共享下拉那一份：自定义模型弹窗与这里用的是同一组取值。
 */
export type { TriState }

/** 弹窗里的一行：目录里的一条，或者人工加的一条。 */
export interface ModelRow {
  /**
   * 列表里那个稳定键。
   *
   * 不能用下标：删掉中间一行，后面每行的键都往前挪一位，输入框里正打着的字
   * 与焦点会落到别的模型上。
   */
  key: string
  id: string
  /** 目录里没有这一条：人工加的。 */
  added: boolean
  /**
   * 输入框里的原文。`effortOptions` 是档位那一格的逗号原文：勾选、chip 上移除、
   * 手敲一档，写的都是这一格。
   */
  text: Record<TextField, string>
  /** 是否支持 thinking、能不能选档（见 `ThinkingMode`）。 */
  thinking: ThinkingMode
  toolCall: TriState
  /**
   * 这个模型强制走的协议（平台 bases 的 key）。
   * 空串 = 跟随平台默认协议（人工条目里没给、或给的是空串，都按这个摆）。
   */
  protocol: string
  /** 计费那块填着的币种：CNY / USD / CREDITS（积分）。 */
  billingCurrency: string
  /** 这一轮改过哪几格。没改的格不写进人工条目。 */
  touched: OverrideField[]
  /**
   * 库里已经写着的人工条目：用户没碰的格要原样带上去。
   *
   * 保存一条就是换掉它那一整行，没带上的格等于没写 —— 改显示名的时候不把库里
   * 那几个数字带上，它们就回到代码/上游那份值了。
   */
  saved?: OverrideInput
}

function emptyText(): Record<TextField, string> {
  return {
    displayName: '',
    contextWindow: '',
    maxOutputTokens: '',
    effortOptions: '',
    credits: '',
    billingInput: '',
    billingOutput: '',
    billingCacheRead: '',
    billingCacheRetention: '',
    billingMultiplier: '',
  }
}

/**
 * 服务端给的一条人工条目 → 只带写着值的那些格。
 *
 * 档位这一格要分两件事：`effort_options` 没给 = 没写；给了空列表 = 明确不能
 * 选档。两者都原样带到输入里。
 */
export function toOverrideInput(item: ModelOverride): OverrideInput {
  const input: OverrideInput = { id: item.id }
  if (item.displayName !== undefined && item.displayName !== '') {
    input.displayName = item.displayName
  }
  if (item.contextWindow !== undefined) {
    input.contextWindow = item.contextWindow
  }
  if (item.maxOutputTokens !== undefined) {
    input.maxOutputTokens = item.maxOutputTokens
  }
  if (item.reasoning !== undefined) input.reasoning = item.reasoning
  if (item.toolCall !== undefined) input.toolCall = item.toolCall
  if (item.effortOptions !== undefined) {
    input.effortOptions = { levels: [...item.effortOptions.levels] }
  }
  if (item.credits !== undefined) input.credits = item.credits
  if (item.billingMode !== undefined) input.billingMode = item.billingMode
  if (item.billingCurrency !== undefined) {
    input.billingCurrency = item.billingCurrency
  }
  if (item.billingInputPerMillion !== undefined) {
    input.billingInputPerMillion = item.billingInputPerMillion
  }
  if (item.billingOutputPerMillion !== undefined) {
    input.billingOutputPerMillion = item.billingOutputPerMillion
  }
  if (item.billingCacheReadPerMillion !== undefined) {
    input.billingCacheReadPerMillion = item.billingCacheReadPerMillion
  }
  if (item.billingCacheRetentionPerMillion !== undefined) {
    input.billingCacheRetentionPerMillion = item.billingCacheRetentionPerMillion
  }
  if (item.billingMultiplier !== undefined) {
    input.billingMultiplier = item.billingMultiplier
  }
  // protocol：空串与没给同义，都按「跟随平台默认」摆，不往人工条目里带空串。
  if (item.protocol !== undefined && item.protocol !== '') {
    input.protocol = item.protocol
  }
  return input
}

/**
 * 打开弹窗时的那几行：目录里的模型一行一条，人工补进来的排在后面。
 *
 * 目录与人工那部分都来自服务端：`ListModels { upstreamId }` 给目录，
 * `ListModelOverrides { platformId }` 给人写的那一份。面板不自己推断「这个模型
 * 有没有被改过」—— 人工那份里有它的 id 就是改过。
 */
export function modelRows(
  catalog: CatalogModel[],
  overrides: ModelOverride[]
): ModelRow[] {
  const saved = new Map(
    overrides.map((item) => [item.id, toOverrideInput(item)])
  )
  const rows = catalog.map((model) => rowOf(model.id, model, saved.get(model.id)))
  for (const [id, item] of saved) {
    // 目录里已经有它了：那就是「改了它」，不是「加它」。
    if (catalog.some((model) => model.id === id)) continue
    rows.push(rowOf(id, undefined, item))
  }
  return rows
}

/**
 * 这一行现在跟它刚进来时差哪几格。
 *
 * 保存按钮拿它判「有没有改动」：一格都没差就不发请求。比的是控件里那几格的
 * 原文（数字格的空与 0 分得开），外加 `idChanged` 管的那个模型 id。
 */
export function changedFields(
  row: ModelRow,
  pristine: ModelRow
): OverrideField[] {
  const out: OverrideField[] = []
  if (row.text.displayName.trim() !== pristine.text.displayName.trim()) {
    out.push('displayName')
  }
  if (row.text.contextWindow.trim() !== pristine.text.contextWindow.trim()) {
    out.push('contextWindow')
  }
  if (row.text.maxOutputTokens.trim() !== pristine.text.maxOutputTokens.trim()) {
    out.push('maxOutputTokens')
  }
  if (row.text.credits.trim() !== pristine.text.credits.trim()) {
    out.push('credits')
  }
  if (row.toolCall !== pristine.toolCall) out.push('toolCall')
  if (row.protocol !== pristine.protocol) out.push('protocol')
  if (billingChanged(row, pristine)) out.push('billing')
  // 档位那一格也归在 `thinking` 下：勾了哪几档、和不支持 thinking 是同一件事的
  // 两个说法。比的是分好的那几档：多打的逗号、空白不算改动。
  if (
    row.thinking !== pristine.thinking ||
    splitLevels(row.text.effortOptions).join('\u0000') !==
      splitLevels(pristine.text.effortOptions).join('\u0000')
  ) {
    out.push('thinking')
  }
  return out
}

/**
 * 计费那一块（币种、单价、缓存维持、倍率）跟刚进来时是不是不一样。
 *
 * 整块算一格：它们是一个说法，只改了币种也是改了计费。
 */
function billingChanged(row: ModelRow, pristine: ModelRow): boolean {
  if (row.billingCurrency !== pristine.billingCurrency) return true
  return BILLING_PRICE_TEXTS.some(
    (field) => row.text[field].trim() !== pristine.text[field].trim()
  )
}

/** 模型 id 改过没有。改成一个新 id 是「照这条再建一条」，见 `withId`。 */
export function idChanged(row: ModelRow, pristine: ModelRow): boolean {
  return row.id.trim() !== pristine.id.trim()
}

/**
 * 把这一行的模型 id 换成 `id`。
 *
 * 换成一个新 id 就是「拿这条当模板再建一条」：字段照现在看到的留着，但库里那条
 * 人工条目不属于它 —— 那是原来那个 id 的。所以这里把它自己那几格写成值（用户看
 * 得见的就是这些值），删掉原来那条人工条目的关联。
 *
 * 换回原来那个 id：人工那一份又归它了，只把真跟原来不一样的格记成「改过」。
 */
export function withId(
  row: ModelRow,
  id: string,
  pristine: ModelRow
): ModelRow {
  if (idChanged({ ...row, id }, pristine)) {
    return {
      ...row,
      id,
      added: true,
      saved: undefined,
      // 看得见的那些值都写成新的这一条的。只有一格例外：thinking 还是 `unset`
      // （本来就没来源），不能把「看不见的不知道」写成「已经写了」。
      touched: ALL_FIELDS.filter(
        (field) => field !== 'thinking' || row.thinking !== 'unset'
      ),
    }
  }
  return {
    ...row,
    id,
    added: pristine.added,
    saved: pristine.saved,
    touched: changedFields(row, pristine),
  }
}
let newRowCount = 0

/** 人工加的一行：id 空着，等用户填。 */
export function newRow(): ModelRow {
  newRowCount += 1
  return {
    key: `人工:新 ${newRowCount}`,
    id: '',
    added: true,
    text: { ...emptyText(), effortOptions: 'low, medium, high' },
    thinking: 'levels',
    toolCall: 'yes',
    protocol: '',
    billingCurrency: BILLING_CURRENCIES[0],
    touched: ['thinking', 'toolCall'],
  }
}

/**
 * 去掉这一行的人工那部分。
 *
 * 人工加的行整条拿掉：它本来只因为人工条目才在列表里。这里不能按 id 去目录里
 * 找 —— 人工加的行把 id 填成目录里已有的（比如 glm-4.6）时，找回来的是目录那一
 * 行，列表里就多出第二个 glm-4.6，报重复、存不下去，而两条都没有删掉按钮。
 *
 * 目录里有的：回到目录那份值。
 */
export function dropOverride(
  row: ModelRow,
  catalog: CatalogModel[]
): ModelRow[] {
  if (row.added) return []
  const model = catalog.find((item) => item.id === row.id)
  if (!model) return []
  return [rowOf(model.id, model, undefined)]
}

/** 把某一格记成「改过了」。 */
export function touchField(
  touched: OverrideField[],
  field: OverrideField
): OverrideField[] {
  return touched.includes(field) ? touched : [...touched, field]
}

function rowOf(
  id: string,
  model: CatalogModel | undefined,
  saved: OverrideInput | undefined
): ModelRow {
  const savedLevels = saved?.effortOptions?.levels
  const catalogLevels = model?.effortOptions ?? []
  // 人工写下的那一份说得最准；没写就看目录里那条模型。两处都没有（人工新填的
  // 一条）就是不知道 —— 摆成 `unset`，不拿任何一个值冒充。
  const reasoning = saved?.reasoning ?? model?.reasoning
  // 人工写了档位就用人工的；目录那一格是 repeated，空表示不知道。
  const tiers = savedLevels ?? catalogLevels
  const thinking: ThinkingMode =
    reasoning === undefined
      ? 'unset'
      : !reasoning
        ? 'none'
        : tiers.length > 0
          ? 'levels'
          : 'fixed'
  // 上游报的计费原件：没有人工覆盖时预填到编辑框里摆出来；「不知道」那一份不摆。
  const billing = model?.billing?.unknown ? undefined : model?.billing
  return {
    key: model ? `目录:${id}` : `人工:${id}`,
    id,
    added: model === undefined,
    text: {
      displayName: saved?.displayName ?? model?.displayName ?? '',
      contextWindow: numberText(saved?.contextWindow, model?.contextWindow),
      maxOutputTokens: numberText(saved?.maxOutputTokens, model?.maxOutputTokens),
      effortOptions: tiers.join(', '),
      credits: creditsText(saved?.credits, model?.credits),
      // 计费那几格：人工写了用人工的，没写就用目录里上游报的那份预填到编辑框。上游
      // 的「不知道」（unknown）不预填，别把不知道摆成 0。预填只是摆出来：这一轮没
      // 碰计费时它仍不进人工条目（走 touched 那一道门）。
      billingInput: priceText(
        saved?.billingInputPerMillion ?? billing?.inputPerMillion
      ),
      billingOutput: priceText(
        saved?.billingOutputPerMillion ?? billing?.outputPerMillion
      ),
      billingCacheRead: priceText(
        saved?.billingCacheReadPerMillion ?? billing?.cacheReadPerMillion
      ),
      billingCacheRetention: priceText(
        saved?.billingCacheRetentionPerMillion ??
          billing?.cacheRetentionPerMillion
      ),
      billingMultiplier: priceText(saved?.billingMultiplier ?? billing?.credits),
    },
    thinking,
    toolCall: triState(saved?.toolCall, model?.toolCall),
    // 人工那份写了协议就摆它；空串/没给都按「跟随平台默认」。
    protocol: saved?.protocol ?? '',
    billingCurrency:
      saved?.billingCurrency ?? catalogCurrency(billing?.currency),
    touched: [],
    saved,
  }
}

/** 目录报的币种归一到能选的值：认得才用，不认得回到默认币种。 */
function catalogCurrency(currency: string | undefined): string {
  const code = currency?.trim().toUpperCase() ?? ''
  return (BILLING_CURRENCIES as readonly string[]).includes(code)
    ? code
    : BILLING_CURRENCIES[0]
}

/** 单价那一格的原文：没写就空着，0 要写成 0（0 是免费，不能当没写）。 */
function priceText(saved?: number): string {
  return saved === undefined ? '' : String(saved)
}

/**
 * 整数那两格的原文（上下文、输出上限）。
 *
 * 目录里这两格没有「有没有」这一说：0 说的是「不知道」，所以留空（不拿 0 冒充
 * 一个数字）。人写下的 0 照写。
 */
function numberText(saved?: number, fromCatalog?: number): string {
  if (saved !== undefined) return String(saved)
  if (fromCatalog === undefined || fromCatalog === 0) return ''
  return String(fromCatalog)
}

/**
 * 倍率那一格的原文。
 *
 * 目录里这一格分得清「没给」与「给了 0」：没给就是不知道（格子空着），给了 0
 * 就是免费，要写成 0 —— 空着会被读成不知道。
 */
function creditsText(saved?: number, fromCatalog?: number): string {
  if (saved !== undefined) return String(saved)
  if (fromCatalog === undefined) return ''
  return String(fromCatalog)
}

function triState(
  saved: boolean | undefined,
  fromCatalog: boolean | undefined
): TriState {
  if (saved !== undefined) return saved ? 'yes' : 'no'
  if (fromCatalog === undefined) return 'inherit'
  return fromCatalog ? 'yes' : 'no'
}

/**
 * 保存时发上去的那一条。
 *
 * 弹窗一次只发当前在改的那一条：SetModelOverrides 按 id 覆盖，没发来的条目
 * 原封不动，所以别的那几条不会被这一单碰到。两条规矩：
 *
 * 1. 只写改过的格。没改的格不发，人工条目里就不会把代码/上游那份值固化成人工值。
 * 2. 目录里、这一轮没碰过、原来也没有人工条目的行整条不发 —— 发一条只写 id 的
 *    条目是「把它加进目录」，跟「没动它」是两件事。
 *
 * 原来就写着的人工格：这一轮没碰的照旧带上（换掉的是那一整行，不带就等于没写）。
 * 这一轮改过又清空的格不带：清空表示回到代码/上游那份值。
 */
export function overridesFromRows(rows: ModelRow[]): OverrideInput[] {
  const entries: OverrideInput[] = []
  for (const row of rows) {
    const base = row.saved
    if (!row.added && base === undefined && row.touched.length === 0) continue
    const entry: OverrideInput = { id: row.id.trim() }
    if (base) {
      if (!row.touched.includes('displayName') && base.displayName !== undefined) {
        entry.displayName = base.displayName
      }
      if (
        !row.touched.includes('contextWindow') &&
        base.contextWindow !== undefined
      ) {
        entry.contextWindow = base.contextWindow
      }
      if (
        !row.touched.includes('maxOutputTokens') &&
        base.maxOutputTokens !== undefined
      ) {
        entry.maxOutputTokens = base.maxOutputTokens
      }
      if (!row.touched.includes('thinking') && base.reasoning !== undefined) {
        entry.reasoning = base.reasoning
      }
      if (!row.touched.includes('protocol') && base.protocol !== undefined) {
        entry.protocol = base.protocol
      }
      if (!row.touched.includes('toolCall') && base.toolCall !== undefined) {
        entry.toolCall = base.toolCall
      }
      if (
        !row.touched.includes('thinking') &&
        base.effortOptions !== undefined
      ) {
        entry.effortOptions = { levels: [...base.effortOptions.levels] }
      }
      if (!row.touched.includes('credits') && base.credits !== undefined) {
        entry.credits = base.credits
      }
      // 计费那一块没碰：库里写的那份原样带上去（换掉的是那一整行，不带就等于
      // 没写）。
      if (!row.touched.includes('billing')) copyBilling(base, entry)
    }
    if (row.touched.includes('displayName')) {
      const text = row.text.displayName.trim()
      if (text) entry.displayName = text
    }
    if (row.touched.includes('contextWindow')) {
      const value = numberValue(row.text.contextWindow)
      if (value !== undefined) entry.contextWindow = value
    }
    if (row.touched.includes('maxOutputTokens')) {
      const value = numberValue(row.text.maxOutputTokens)
      if (value !== undefined) entry.maxOutputTokens = value
    }
    if (row.touched.includes('thinking') && row.thinking !== 'unset') {
      // 一格多态 → 契约里那两格。不支持 thinking 就只说不支持：档位那一格
      // 不带，也就不会把它回写成「能选档、一档都没有」。
      entry.reasoning = row.thinking !== 'none'
      if (row.thinking === 'fixed') entry.effortOptions = { levels: [] }
      if (row.thinking === 'levels') {
        const tiers = splitLevels(row.text.effortOptions)
        // 空的下不了（校验会拦），真到这一步也不拿空列表冒充「不能选档」。
        if (tiers.length) entry.effortOptions = { levels: tiers }
      }
    }
    // 协议：选了具体协议才写这一格；改回「跟随默认」靠整条替换时不带这一格。
    if (row.touched.includes('protocol') && row.protocol !== '') {
      entry.protocol = row.protocol
    }
    if (row.touched.includes('toolCall') && row.toolCall !== 'inherit') {
      entry.toolCall = row.toolCall === 'yes'
    }
    if (row.touched.includes('credits')) {
      const value = numberValue(row.text.credits)
      if (value !== undefined) entry.credits = value
    }
    if (row.touched.includes('billing')) writeBilling(row, base, entry)
    entries.push(entry)
  }
  return entries
}

/**
 * 库里那一份计费 → 发上去的那一条（没碰计费时用）。
 *
 * 换掉的是那一整行，所以写着值的每一格都要带上；方式与币种各自有值才带。
 */
function copyBilling(base: OverrideInput, entry: OverrideInput): void {
  if (base.billingMode !== undefined) entry.billingMode = base.billingMode
  if (base.billingCurrency !== undefined) entry.billingCurrency = base.billingCurrency
  if (base.billingInputPerMillion !== undefined) {
    entry.billingInputPerMillion = base.billingInputPerMillion
  }
  if (base.billingOutputPerMillion !== undefined) {
    entry.billingOutputPerMillion = base.billingOutputPerMillion
  }
  if (base.billingCacheReadPerMillion !== undefined) {
    entry.billingCacheReadPerMillion = base.billingCacheReadPerMillion
  }
  if (base.billingCacheRetentionPerMillion !== undefined) {
    entry.billingCacheRetentionPerMillion = base.billingCacheRetentionPerMillion
  }
  if (base.billingMultiplier !== undefined) {
    entry.billingMultiplier = base.billingMultiplier
  }
}

/**
 * 界面上的计费那一块 → 发上去的那几格。
 *
 * 这几格不再按「方式」二选一：单价、缓存维持、倍率都是同一条人工计费里能同时写
 * 下的值，填了哪个就写哪个；空着的格不写（= 回到代码/上游那份值）。
 *
 * 方式那一格只在原有那条写着同一个方式时照抄：契约里写了方式就按方式算，填了
 * 单价又照抄原来的 `none` 等于把刚填的价丢掉。原有方式与新填的格对不上就不写，
 * 由后端按填的格推断（有单价/缓存维持/币种→token，否则有倍率→multiplier）。
 */
function writeBilling(
  row: ModelRow,
  base: OverrideInput | undefined,
  entry: OverrideInput
): void {
  const prices = [
    ['billingInputPerMillion', 'billingInput'],
    ['billingOutputPerMillion', 'billingOutput'],
    ['billingCacheReadPerMillion', 'billingCacheRead'],
    ['billingCacheRetentionPerMillion', 'billingCacheRetention'],
  ] as const
  let priced = false
  for (const [field, text] of prices) {
    const value = numberValue(row.text[text])
    if (value === undefined) continue
    entry[field] = value
    priced = true
  }
  const multiplier = numberValue(row.text.billingMultiplier)
  if (multiplier !== undefined) entry.billingMultiplier = multiplier
  const currency = row.billingCurrency.trim()
  const baseCurrency = base?.billingCurrency ?? BILLING_CURRENCIES[0]
  // 换币种也是冲着按 token 计价去的：只换币种、没填价时也要把它写下去。
  const currencyChanged = currency !== '' && currency !== baseCurrency
  if (currency !== '' && (priced || currencyChanged)) entry.billingCurrency = currency
  const mode: string = priced
    ? 'token'
    : multiplier !== undefined
      ? 'multiplier'
      : currencyChanged
        ? 'token'
        : 'none'
  // 原有方式与新填的格说的是同一件事才照抄，否则交给后端按填的格推断。
  if (base?.billingMode !== undefined && base.billingMode === mode) {
    entry.billingMode = mode
  }
}

function numberValue(text: string): number | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : undefined
}

/** 整数那几格：只收非负整数，超了 int32 也先拦下。判据与主路由那个弹窗同一份。 */
function countMessage(text: string, label: string): string | null {
  const problem = intFieldProblem(text)
  if (problem === null) return null
  return i18n.t('openPlatforms.fieldNeedInteger', {
    field: label,
    problem: intFieldProblemText(problem),
  })
}

/** 倍率：是个数就行，不能是负数；空着表示不知道。 */
function creditsMessage(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return i18n.t('openPlatforms.creditsNeedNumber')
  if (value < 0) return i18n.t('openPlatforms.creditsNotNegative')
  return null
}

/** 计费那几格里的一个单价：是个非负数就行；空着表示「不写这一格」。 */
function priceMessage(text: string, label: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return i18n.t('openPlatforms.fieldNeedNumber', { field: label })
  if (value < 0) return i18n.t('openPlatforms.fieldNotNegative', { field: label })
  return null
}

/** 界面上那一格该标红（错误挂在哪一格）。 */
export type ProblemField = 'id' | TextField

/**
 * 一条错误。
 *
 * 每条都带着是哪一行（模型 id，人工加的行还没填 id 时说「新模型 N」）与哪一格
 * —— 光说「要填整数」，一列里有十行就不知道是哪一行。
 */
export interface RowProblem {
  /** 摆在界面上那一整句：`glm-4.6 · 上下文：要填整数`。 */
  text: string
  field: ProblemField
  /** 这条错误牵着的行。两行 id 填成同一个是同一条错误，两行都要指过来。 */
  rowIndexes: number[]
}

/**
 * 现在为什么不能保存。空数组表示没问题。
 *
 * 判据都在这里，弹窗只照它画：id 必填、不重复，数字格要填数字，选了「指定
 * 档位」就至少填一档。别的都由服务端说 —— 它说哪一格不合法，那句话原样显示。
 *
 * 同样一句话只摆一次：两行 id 填成同一个，那条「重复」两行各说一遍就是同一句
 * 话摆两遍。
 */
export function listProblems(rows: readonly ModelRow[]): RowProblem[] {
  const duplicates = duplicateIds(rows)
  const exact = exactIdCounts(rows)
  const out: RowProblem[] = []
  const seen = new Map<string, RowProblem>()

  const add = (index: number, field: ProblemField, message: string) => {
    const label = rowLabel(rows[index], index)
    const text = `${label} · ${message}`
    const known = seen.get(text)
    if (known) {
      if (!known.rowIndexes.includes(index)) known.rowIndexes.push(index)
      return
    }
    const problem: RowProblem = { text, field, rowIndexes: [index] }
    seen.set(text, problem)
    out.push(problem)
  }

  rows.forEach((row, index) => {
    const id = row.id.trim()
    if (id === '') add(index, 'id', i18n.t('openPlatforms.modelIdEmpty'))
    else if (duplicates.includes(id.toLowerCase())) {
      // 两个 id 只差大小写：路由匹配不分大小写，存下去就是同一个模型的两条
      // 元数据在撞。两种分开说：一模一样是重名，换个写法是一模一样的另拼法。
      add(
        index,
        'id',
        (exact.get(id) ?? 0) > 1
          ? i18n.t('openPlatforms.modelIdDuplicate')
          : i18n.t('openPlatforms.modelIdCaseOnly')
      )
    }
    const context = countMessage(
      row.text.contextWindow,
      i18n.t('openPlatforms.contextLabel')
    )
    if (context) add(index, 'contextWindow', context)
    const output = countMessage(
      row.text.maxOutputTokens,
      i18n.t('openPlatforms.maxOutputLabel')
    )
    if (output) add(index, 'maxOutputTokens', output)
    const credits = creditsMessage(row.text.credits)
    if (credits) add(index, 'credits', credits)
    // 计费那几格全都校：它们不再按方式二选一，填进格子的都是会发出去的值。
    const prices = [
      ['billingInput', i18n.t('openPlatforms.priceInput')],
      ['billingOutput', i18n.t('openPlatforms.priceOutput')],
      ['billingCacheRead', i18n.t('openPlatforms.priceCacheRead')],
      ['billingCacheRetention', i18n.t('openPlatforms.priceCacheRetention')],
    ] as const
    for (const [field, label] of prices) {
      const problem = priceMessage(row.text[field], label)
      if (problem) add(index, field, problem)
    }
    const multiplier = priceMessage(
      row.text.billingMultiplier,
      i18n.t('openPlatforms.billingMultiplierLabel')
    )
    if (multiplier) add(index, 'billingMultiplier', multiplier)
    if (
      row.thinking === 'levels' &&
      splitLevels(row.text.effortOptions).length === 0
    ) {
      add(index, 'effortOptions', i18n.t('openPlatforms.levelsAtLeastOne'))
    }
  })
  return out
}

/** 这一行叫什么：有 id 用它，人工加的行还没填 id 就说第几行。 */
function rowLabel(row: ModelRow, index: number): string {
  return row.id.trim() || i18n.t('openPlatforms.newModelRow', { index: index + 1 })
}

/**
 * 重复的模型 id（不分大小写），已经并成小写。
 *
 * 判据是路由那一侧的：匹配模型 id 不分大小写（lib/router/catalog.ts），两条
 * 只差大小写的 id 就是同一个模型的，存下去互相打架 —— 服务端也是这么拒的
 * （MODEL_ID_DUPLICATE）。
 */
export function duplicateIds(rows: readonly ModelRow[]): string[] {
  return [...sameIdCounts(rows).entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
}

/** 每个 id（并成小写）出现了几次。 */
function sameIdCounts(rows: readonly ModelRow[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const id = row.id.trim()
    if (!id) continue
    const folded = id.toLowerCase()
    counts.set(folded, (counts.get(folded) ?? 0) + 1)
  }
  return counts
}

/** 每个 id（原样）出现了几次：分辨「一模一样」与「只差大小写」。 */
function exactIdCounts(rows: readonly ModelRow[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const id = row.id.trim()
    if (!id) continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}
