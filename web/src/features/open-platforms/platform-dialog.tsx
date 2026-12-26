import { useEffect, useMemo, useRef, useState } from 'react'

import { useTranslation } from 'react-i18next'
import i18n from '@/lib/i18n'
import type { Upstream } from '@/gen/agentfacade/admin/v1/admin_pb'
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
import { RouteAddressField } from '@/components/route-address-field'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { describeErrorText } from '@/lib/errors'
import type { PlatformKind } from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  isPluginPlatformKind,
  platformKindHint,
  platformKindPlaceholder,
  platformKindReadout,
  type PlatformKindList,
} from './platform-kinds'
import {
  PLATFORM_TEMPLATES,
  type HeaderField,
  type PlatformTemplate,
} from './templates'
import {
  basesProblem,
  filledBases,
  platformIdFromBaseUrl,
  platformProblems,
  resolveDefaultProtocol,
  missingText,
  type BasesDraft,
  type PlatformField,
  type ProtocolKey,
} from './platform-form'

/** 必填标记：视觉上跟在 label 后面一个星号，不进可访问名（测试仍按原标签查）。 */
const requiredLabel = "after:ms-0.5 after:text-destructive after:content-['*']"

/** 两个协议 base 输入框：key 是协议名，labelKey 是界面上的名字。 */
const PROTOCOL_FIELDS: {
  key: ProtocolKey
  labelKey: 'openPlatforms.basesResponsesLabel' | 'openPlatforms.basesMessagesLabel'
}[] = [
  { key: 'responses', labelKey: 'openPlatforms.basesResponsesLabel' },
  { key: 'messages', labelKey: 'openPlatforms.basesMessagesLabel' },
]

export type PlatformSubmit = AddPlatformSubmit | UpdatePlatformSubmit

/**
 * 新增那一单。
 *
 * 类型是建平台时选的一格，这一单必带 kind（改平台见 UpdatePlatformSubmit）。
 */
export type AddPlatformSubmit = {
  id: string
  label: string
  baseUrl: string
  /** 模型清单接口的完整地址：填了整段用它，空 = 后端取 baseUrl + /models。 */
  modelsUrl?: string
  /** 平台 kind：API 开放平台是 api，插件平台是清单里的一条 kind。 */
  kind: string
  /**
   * API 开放平台的协议 base（协议 key -> URL）：至少一个。
   * 插件平台行不带这一格。
   */
  bases?: Record<string, string>
  /** API 开放平台的默认协议，必须是 bases 的 key；插件平台行不带这一格。 */
  defaultProtocol?: string
  /** 转发时注入的头（有序）：开放平台每次携带完整列表，插件注册平台不提交该字段。 */
  headers?: HeaderField[]
  /** 选填 api_key：填了就在同一次保存里连建账号并写入（AddPlatform→AddAccount→SetProviderKeys）。 */
  apiKey?: string
}

/**
 * 修改那一单。
 *
 * kind 是 optional string：只有用户把方言改成了不同的有效值才带，没改不带；
 * 插件注册平台固定不可改，这一单里没有它。
 * 插件注册平台不提交地址字段：该字段不出现，而不是出现为空串。
 */
export type UpdatePlatformSubmit = {
  /** 行定位主键（platform.primaryId）：后端按它找行，改路由地址也不变 */
  primaryId: bigint
  /**
   * 改路由地址时带上新值：契约里 `route_address` 是 optional string，
   * 不给 = 不改。只在真的变了的时候带，没变不带。
   */
  routeAddress?: string
  label: string
  /** 插件注册平台不提交该字段。 */
  baseUrl?: string
  /**
   * 模型清单接口：编辑时原样带当前值（空串 = 清空、回落默认），
   * 插件注册平台不提交该字段。
   */
  modelsUrl?: string
  /**
   * 自动填充模型参数。
   *
   * 没动过这一格就不带：后端「没给 = 别动这一格」，带一个默认值是错的（那是
   * 明确写了一遍）。关掉这一格要带 `false`，它与「没给」不是一回事。
   */
  traitsFromCommon?: boolean
  /** 非插件开放平台改了 kind 才带：optional string，没改不带。 */
  kind?: string
  /**
   * 转发时注入的头（有序）：开放平台每次保存都发完整列表（含空列表 = 清空）。
   * 插件注册平台不提交该字段。
   */
  headers?: HeaderField[]
  /**
   * API 开放平台改协议 base 时带上（协议 key -> URL）。
   * 没动这一格就不带：没给 = 别动这一格。
   */
  bases?: Record<string, string>
  /** API 开放平台改默认协议时带上：optional string，必须是 bases 的 key。 */
  defaultProtocol?: string
  /**
   * 平台行级开关：只有用户动过这一格才带。
   * 没给 = 别动这一格；关掉要带 false，与没给不是一回事。
   */
  enabled?: boolean
}

type Draft = {
  id: string
  label: string
  /**
   * 名字是不是用户自己敲的。
   *
   * 面板填的名字（预置的名字、模板的名字）不是用户的值：换一条类型时该跟着换。
   * 靠「现在这个名字是不是上一条的名字」猜是不行的 —— 两条类型同名的时
   * 候猜不出来，而且上一条名字本身也是面板填的。只有名字那一格的 onChange
   * 置这个标志。
   */
  labelEdited: boolean
  /** 协议 base 草稿：responses 是 OpenAI 兼容，messages 是 Anthropic 兼容，空 = 没填这一格。 */
  bases: BasesDraft
  /** 模型清单接口草稿：空 = 走默认（平台地址 + /models）。 */
  modelsUrl?: string
  /**
   * 用户选的默认协议（bases 的 key）。
   * 空串 = 没选：只填一个 base 时由 resolveDefaultProtocol 自动用那一个。
   */
  defaultProtocol: string
  /** 用户动过 bases 那两格或默认协议吗。动过才在编辑时往请求里放 bases。 */
  basesEdited: boolean
  /** 平台行级开关现在开着没有。 */
  enabled: boolean
  /** 用户动过平台开关吗。动过才往请求里放 enabled。 */
  enabledEdited: boolean
  /**
   * 选中的那一条（就是 PlatformKind 的 kind）。
   * 新增时清单到手后默认第一条；改平台时初始化成该平台当前的 kind。
   */
  choice: string
  /** 自动填充模型参数这一格现在开着没有（这一格缺失时按关显示）。 */
  traitsFromCommon: boolean
  /**
   * 用户动过这一格吗。
   *
   * 没动过就不往请求里放（后端「没给 = 别动」）：面板不替用户把现在的值再写
   * 一遍。
   */
  traitsFromCommonEdited: boolean
  /** 注入头草稿：有序，删光就是空列表（保存 = 清空）。 */
  headers: HeaderField[]
  /** 选填 api_key 草稿（新增时）：空 = 只建平台行；非空三步连调。 */
  apiKey: string
}

export type KindOption = {
  /** 下拉身份：就是 kind。 */
  value: string
  label: string
  /** 注册表条目：类型名与默认地址都从它来。 */
  kind: PlatformKind
}

/**
 * 下拉条目：服务端登记的全部类型（ListPlatformKinds），照服务端顺序。
 *
 * API 开放平台是一条 category 为 open 的 kind（api）；插件平台是每个插件
 * manifest platforms[] 条目的一条 kind。平台行由 kind 标识。
 */
export function kindOptionsFrom(kinds: PlatformKind[]): KindOption[] {
  return kinds.map((item) => ({ value: item.kind, label: item.label, kind: item }))
}
/**
 * 新增或修改一个开放平台。
 *
 * 新增只有三格（id、名字、地址）：服务端建的就是一个空平台，不接 key、不接
 * 模型清单。修改是整单提交 —— 名字、地址、模型目录一起发过去，
 * 空串表示清空。
 *
 * 插件注册平台仅可编辑名字；其余字段由插件注册信息提供，面板不展示也不提交。
 * （改了会话就接不上），面板不摆那几格，提交时按预置填。
 *
 * id 能不能用、地址是不是网址，面板先用自己手头的数据判（平台列表、账号
 * id）：判出来的问题摆在那一格下面，保存按钮灰着，请求不发。服务端那套校验
 * 照样在，它管的是别的客户端与并发 —— 那时它说不行就是不行，那句话原样显示。
 */
export function PlatformDialog({
  open,
  platform: targetPlatform,
  existing,
  kinds,

  pending,
  error,
  onSubmit,
  onOpenChange,
}: {
  open: boolean
  /** 要改的平台。新增的时候不给。 */
  platform?: Upstream
  /** 表里现有的平台（含播种的插件行）：id 重不重、是不是账号名，看它。 */
  existing: readonly Upstream[]
  /** 建平台时能选的类型清单：三档（加载中 / 取不到 / 到手）。 */
  kinds: PlatformKindList
  pending: boolean
  /** 上一次提交的错误：服务端的话，原样显示。 */
  error?: unknown
  /**
   * 交上去。新增那一单带 kind，改那一单不带（`PlatformSubmit` 是两个类型）。
   */
  onSubmit: (input: PlatformSubmit) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  // 关窗动画期间父组件会把 platform 清成 undefined；保留最后一份，
  // 免得弹框在淡出时先闪成「新增」再消失。重新打开时才按新的一单重置。
  const wasOpenRef = useRef(open)
  const lastPlatformRef = useRef<Upstream | undefined>(targetPlatform)
  if (open && !wasOpenRef.current) {
    lastPlatformRef.current = targetPlatform
  } else if (targetPlatform) {
    lastPlatformRef.current = targetPlatform
  }
  wasOpenRef.current = open
  const platform = targetPlatform ?? lastPlatformRef.current
  const [draft, setDraft] = useState<Draft>(() => toDraft(platform))
  /** 模板搜索框里的字：按名字或 id 过滤模板列表。 */
  const [templateQuery, setTemplateQuery] = useState('')
  /** 选中的那条模板：只是标一下，不参与提交。 */
  const [pickedTemplate, setPickedTemplate] = useState<string>('')

  useEffect(() => {
    // 打开的时候按这一单重铺草稿。
    //
    // 依赖里也盯平台 id：弹窗开着的时候父组件换了平台（列表刷新、或者从别处
    // 点进来），只盯 open 的话表单留着上一个平台的旧值、标题是新名字，提交
    // 就写错了行。服务端那边只是同一个平台的值变了，不重铺 —— 那会把用户已经
    // 填的东西抹掉。
    if (open) {
      setDraft(toDraft(platform))

      setTemplateQuery('')
      setPickedTemplate('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, platform?.id])

  /** 模板列表：按名字或 id 过滤（大小写不管）。 */
  const shownTemplates = useMemo(() => {
    const query = templateQuery.trim().toLowerCase()
    if (!query) return []
    return PLATFORM_TEMPLATES.filter(
      (item) =>
        item.label.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query)
    )
  }, [templateQuery])

  const patch = (part: Partial<Draft>) =>
    setDraft((prev) => ({ ...prev, ...part }))


  /** 注入头：按序改一格。下标靠 React key 与顺序绑在一起，移动时整行跟着走。 */
  const changeHeader = (
    index: number,
    field: keyof HeaderField,
    value: string
  ) =>
    setDraft((prev) => ({
      ...prev,
      headers: prev.headers.map((item, i) =>
        i === index ? { ...item, [field]: value } : item
      ),
    }))

  /** 加一条空行：顺序就是发送顺序，新行追加在末尾。 */
  const addHeader = () =>
    setDraft((prev) => ({
      ...prev,
      headers: [...prev.headers, { name: '', value: '' }],
    }))

  /** 删一条：删光之后草稿是空列表，保存时按「清空」发出去。 */
  const removeHeader = (index: number) =>
    setDraft((prev) => ({
      ...prev,
      headers: prev.headers.filter((_, i) => i !== index),
    }))

  /** 上下移动：换两行的位置，顺序跟着变。 */
  const moveHeader = (index: number, delta: number) =>
    setDraft((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.headers.length) return prev
      const headers = [...prev.headers]
      const [row] = headers.splice(index, 1)
      headers.splice(target, 0, row)
      return { ...prev, headers }
    })

  const editing = platform !== undefined
  // 下拉条目：服务端登记的全部类型（API 开放平台 api + 插件平台的每个 kind）。
  const kindOptions = useMemo(
    () => kindOptionsFrom(kinds.status === 'ready' ? kinds.kinds : []),
    [kinds]
  )
  const chosen = kindOptions.find((item) => item.value === draft.choice)
  const seeded = platform?.pluginRegistered === true
  // 插件注册的平台只展示插件提供的字段；判据来自后端的 plugin_registered。
  const pluginPlatform = seeded
  // 新增时选到插件 kind：这一单建的是插件平台行，同样不摆 bases/头/api_key。
  const pluginChosen =
    !editing && chosen !== undefined && isPluginPlatformKind(chosen.kind)
  const isPluginRow = pluginPlatform || pluginChosen
  // 平台行由 kind 标识：插件行（含新增选到插件 kind）的路由地址就是这个 kind。
  const fixedId = pluginPlatform
    ? (platform?.id ?? '')
    : pluginChosen
      ? (chosen?.kind.kind ?? '')
      : ''
  // 清单现在怎么了：三档各一句（加载中 / 取不到 / 一条也没有）。有得选的时候
  // 这一行不摆；占位符与这行从同一处取，两处说法一致。
  const kindOptionHint = platformKindHint(kinds)
  // 「类型：xxx」那一行（改的时候）：判据在 platform-kinds.ts，卡片用的是同一个。
  const readonlyKind = platform ? platformKindReadout(kinds, platform) : null
  // 编辑时 kind 不可改：当前值不在清单里也要选中显示，不空着。
  const editableKind = editing && !pluginPlatform
  const selectedKind = editableKind
    ? draft.choice
    : chosen
      ? chosen.value
      : ''
  const kindFallback =
    editableKind &&
    draft.choice !== '' &&
    !kindOptions.some((item) => item.value === draft.choice)
      ? (readonlyKind ?? draft.choice)
      : null

  // id 重不重、是不是账号名：看表里现有的平台与它们名下的账号（两边共用一个
  // 命名空间）。改平台时把自己那一行排掉 —— 它当然跟自己的 id 重。
  const takenIds = useMemo(
    () =>
      existing.filter((item) => item.id !== platform?.id).map((item) => item.id),
    [existing, platform?.id]
  )
  const accountIds = useMemo(
    () =>
      existing.flatMap((item) =>
        item.accounts.map((account) => account.id)
      ),
    [existing]
  )
  // API 开放平台填了的协议 base（插件平台没有这一格）。
  const filled = filledBases(draft.bases)
  const filledKeys = Object.keys(filled)
  // 生效的默认协议：选了的、只填一个时的自动值；两个都填没选返回空串。
  const effectiveDefaultProtocol = resolveDefaultProtocol(
    filled,
    draft.defaultProtocol
  )
  // 提交前就能说清的那几件错：id 空/格式/自用/被占，名字空。
  // 新增时路由地址由填了的第一个 base 的域名生成（界面上不摆这一格）。
  const generatedId = editing
    ? ''
    : platformIdFromBaseUrl(
        (filled.responses ?? filled.messages ?? '') as string,
        takenIds,
        accountIds
      )
  const problems = platformProblems({
    // 插件注册平台的 id 由 kind 决定：新增时就是该 kind，照样不查格式、只查占用。
    id: pluginPlatform
      ? undefined
      : editing
        ? draft.id
        : pluginChosen
          ? fixedId
          : generatedId,
    label: draft.label,
    // 地址这一格改成两格协议 base，判据单独算（见下面的 basesCheck）。
    baseUrl: undefined,
    takenIds,
    accountIds,
  })
  /** 这一格是不是有问题：没填的必填格子也标红。 */
  const invalid = (field: PlatformField): boolean =>
    problems[field] !== undefined
  /**
   * 这一格下面摆不摆那句话。
   *
   * 「没填」不摆字：没填的必填格子自己标红，页脚也不再汇总。格式、被占用
   * 这些说得出原因的照旧摆。
   */
  const shown = (field: PlatformField): string | undefined => {
    const text = problems[field]
    if (!text || text === missingText(field)) return undefined
    return text
  }
  // bases 判据：API 开放平台至少填一个合法地址，且默认协议要能定下来。
  // 编辑已有平台且没动过 bases 时不拦 —— 只改名字的保存请求里不带 bases。
  const basesApplicable =
    !isPluginRow && (!editing || draft.basesEdited || filledKeys.length > 0)
  const basesText = basesApplicable ? basesProblem(draft.bases) : null
  const defaultMissing =
    basesApplicable && basesText === null && effectiveDefaultProtocol === ''
  // 有一格不对就不发请求：那些错在保存前就看得见。
  // 注入头只做最轻的同步检查：name / value 非空。其余判据（token、换行、长度、
  // 条数）交服务端，机器码由 describeErrorText 翻人话显示在弹窗里。插件平台
  // 不摆这一区，也不拿它的空值挡保存。
  const headersIncomplete =
    !isPluginRow &&
    draft.headers.some(
      (item) => item.name.trim() === '' || item.value.trim() === ''
    )
  const blocked =
    Object.keys(problems).length > 0 ||
    headersIncomplete ||
    basesText !== null ||
    defaultMissing
  useEffect(() => {
    // 新增：清单到手后默认选第一条（顺序照服务端给的）。改的时候没有这一格。
    //
    // 依赖里带上 open：弹窗每开一次都把草稿重置成空的，重置完得重新选一次。
    // 只看 kinds 的话，清单早就到手了，打开弹窗时这条 effect 不会再跑，类型
    // 就会一直空着（保存一直禁用）。
    if (!open || editing || kindOptions.length === 0) return
    const first = kindOptions[0]
    setDraft((prev) =>
      kindOptions.some((item) => item.value === prev.choice)
        ? prev
        : {
            ...prev,
            choice: first.value,
            // 第一条就是插件平台时，名字跟着这一条走（用户敲过的名字不动）。
            label: prev.labelEdited
              ? prev.label
              : isPluginPlatformKind(first.kind)
                ? first.label
                : prev.label,
          }
    )
  }, [open, editing, kindOptions])

  /**
   * 换一条类型。
   *
   * 名字没被用户改过时清掉：API 条目没有预置名，插件条目用它自己的名字，
   * 留着上一条的名字跟现在选中的类型对不上。
   */
  const chooseKind = (value: string) => {
    if (editing) {
      // 改平台时 kind 不可改（下拉是禁用显示）：只更新草稿里的选中值。
      setDraft((prev) => ({ ...prev, choice: value }))
      return
    }
    const option = kindOptions.find((item) => item.value === value)
    setDraft((prev) => ({
      ...prev,
      choice: value,
      label:
        prev.labelEdited
          ? prev.label
          : option && isPluginPlatformKind(option.kind)
            ? option.label
            : '',
    }))
  }
  /**
   * 选一条模板：把 id、名字、地址三格填上。
   *
   * 填完这三格还是能改的 —— 模板是起点，不是定好的答案。模板表里不做「只能用
   * 一次」那类判断：id 撞了就是那个平台已经存在，服务端会说明。
   */
  const pickTemplate = (template: PlatformTemplate) => {
    setPickedTemplate(template.id)
    patch({
      // 模板也带类型：选了模板就把类型那一格一起填上。
      choice: template.kind,
      label: template.label,
      // 模板给的名字是面板填的，不是用户敲的：换一条类型时该跟着换。
      labelEdited: false,
      // 模板的地址是 OpenAI 兼容口径：填进 responses 这一格，它自动成为默认协议。
      bases: { responses: template.baseUrl, messages: '' },
      defaultProtocol: '',
      basesEdited: true,
      // 模板里的注入头一起预填（没有这一格的模板就是空）。模板只是起点，
      // 用户照旧能改能删 —— 删光保存会把这一格清空。
      headers: (template.headers ?? []).map((item) => ({
        name: item.name,
        value: item.value,
      })),
    })
  }

  const submit = () => {
    if (editing) {
      const shared = {
        // primaryId 永远是这行的主键：后端按它定位平台，routeAddress 才是改后的新值。
        primaryId: platform.primaryId,
        label: draft.label.trim(),
        // 只有真改了才带：route_address 是 optional，没变不带。
        ...(draft.id.trim() !== platform.id
          ? { routeAddress: draft.id.trim() }
          : {}),
      }
      // 插件注册的平台不提交插件未提供的字段（普通字段与平台开关照常可改）。
      if (pluginPlatform) {
        const update: UpdatePlatformSubmit = { ...shared }
        if (draft.enabledEdited) update.enabled = draft.enabled
        onSubmit(update)
        return
      }
      const update: UpdatePlatformSubmit = {
        ...shared,
        // 模型接口每次都带当前值：空串 = 清空（回落默认：默认协议 base + /models）。
        modelsUrl: (draft.modelsUrl ?? (platform as { modelsUrl?: string }).modelsUrl ?? '').trim(),
        // 每次保存都发完整列表：用户删光所有行 = 空列表 = 清空服务端那一份。
        headers: draft.headers.map((item) => ({
          name: item.name.trim(),
          value: item.value.trim(),
        })),
      }
      // 只有用户动过这一格才带：契约里它是 optional bool，没给就是「别动这一格」。
      // 带一个默认值等于替用户写一遍，把它自己改过的值盖回去。
      if (draft.traitsFromCommonEdited) {
        update.traitsFromCommon = draft.traitsFromCommon
      }
      // 只有用户把 kind 改成了不同的有效值才带：optional string，没改不带。
      const nextKind = draft.choice.trim()
      if (nextKind !== '' && nextKind !== platform.kind) {
        update.kind = nextKind
      }
      // 动过 bases（或默认协议）才发这一组：展平后的 items map + 生效的默认协议。
      // 服务端删 base 的冲突错误原样显示在弹窗里（见 error 那一行）。
      if (draft.basesEdited) {
        update.bases = { ...filled }
        update.defaultProtocol = effectiveDefaultProtocol
      }
      if (draft.enabledEdited) update.enabled = draft.enabled
      onSubmit(update)
      return
    }
    // 新增插件平台行：kind 标识这一行，路由地址就是 kind，地址走插件注册信息。
    if (pluginChosen) {
      onSubmit({
        id: fixedId,
        label: draft.label.trim(),
        baseUrl: chosen?.kind.defaultBaseUrl ?? '',
        kind: chosen?.kind.kind ?? '',
      })
      return
    }
    // 新增 API 开放平台：id 由填了的第一个 base 生成；bases 与默认协议必填。
    // api_key 选填并进这一单。
    const add: AddPlatformSubmit = {
      id: generatedId,
      label: draft.label.trim(),
      // base_url 放默认协议的那个 base（服务端以 bases 为准，这一格只是兼容口径）。
      baseUrl: (filled[effectiveDefaultProtocol as ProtocolKey] ?? '') as string,
      modelsUrl: (draft.modelsUrl ?? '').trim(),
      kind: chosen?.kind.kind ?? '',
      bases: { ...filled },
      defaultProtocol: effectiveDefaultProtocol,
      headers: draft.headers.map((item) => ({
        name: item.name.trim(),
        value: item.value.trim(),
      })),
      ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    }
    onSubmit(add)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>
            {editing
              ? t('openPlatforms.editTitle', {
                  name: platform.label || platform.id,
                })
              : t('openPlatforms.addTitle')}
          </DialogTitle>
          {editing ? null : (
            <DialogDescription>
              {t('openPlatforms.addHint')}
            </DialogDescription>
          )}
        </DialogHeader>

        <div className='grid gap-4'>
          {editing && pluginPlatform ? (
            // 插件注册平台的方言由插件注册信息固定，只摆一行只读的。
            // kind 空着、清单没到手都说不准名字：那些时候整行不摆。
            readonlyKind ? (
              <p className='text-sm'>
                {t('openPlatforms.kindReadout', { kind: readonlyKind })}
              </p>
            ) : null
          ) : (
            <>
              {/* 模板表里是第三方厂商的地址与名字：先填几格再改。插件注册平台的
                  id 与地址由预置定，用不上这一块。 */}
              {editing || isPluginRow ? null : (
                <div className='grid gap-2'>
                  <Label htmlFor='platform-template-search'>
                    {t('openPlatforms.templateSearchLabel')}
                  </Label>
                  <Input
                    id='platform-template-search'
                    value={templateQuery}
                    placeholder={t('openPlatforms.templateSearchPlaceholder')}
                    onChange={(event) => setTemplateQuery(event.target.value)}
                  />
                  {templateQuery.trim() !== '' ? (
                    <div
                      role='group'
                      aria-label={t('openPlatforms.templateListLabel')}
                      className='max-h-56 overflow-y-auto rounded-md border'
                    >
                      {shownTemplates.length ? (
                        shownTemplates.map((template) => (
                          <button
                            key={template.id}
                            type='button'
                            aria-current={
                              pickedTemplate === template.id ? 'true' : undefined
                            }
                            onClick={() => pickTemplate(template)}
                            className='flex w-full flex-col items-start gap-0.5 border-b px-3 py-2 text-left last:border-b-0 hover:bg-accent aria-[current=true]:bg-accent'
                          >
                            <span className='text-sm font-medium'>
                              {template.label}
                            </span>
                            <span className='text-xs text-muted-foreground'>
                              {template.baseUrl}
                            </span>
                          </button>
                        ))
                      ) : (
                        <p className='px-3 py-2 text-sm text-muted-foreground'>
                          {t('openPlatforms.templateNone')}
                        </p>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
              <div className='grid gap-2'>
                <Label htmlFor='platform-kind' className={requiredLabel}>
                  {t('openPlatforms.kindLabel')}
                </Label>
                <Select
                  value={selectedKind}
                  disabled={kindOptions.length === 0 || editing}
                  onValueChange={chooseKind}
                >
                  <SelectTrigger
                    id='platform-kind'
                    aria-label={t('openPlatforms.kindLabel')}
                  >
                    <SelectValue placeholder={platformKindPlaceholder(kinds)} />
                  </SelectTrigger>
                  <SelectContent>
                    {kindOptions.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                    {kindFallback !== null ? (
                      <SelectItem
                        key={`fallback-${draft.choice}`}
                        value={draft.choice}
                      >
                        {kindFallback}
                      </SelectItem>
                    ) : null}
                  </SelectContent>
                </Select>
                {/* 清单取不到的时候补上原因。其余两档（还在加载 / 一条也没有）
                    上面那一行占位已经把话说完了，不重复一遍。 */}
                {kindOptionHint ? (
                  <p className='text-xs text-muted-foreground'>
                    {kindOptionHint}
                  </p>
                ) : null}
              </div>
            </>
          )}


          {isPluginRow ? (
            <div className='grid gap-2'>
              <p className='text-sm font-medium'>
                {t('openPlatforms.platformIdLabel')}
              </p>
              <p className='font-mono text-sm'>{fixedId}</p>
            </div>
          ) : editing ? (
            <RouteAddressField
              id='platform-id'
              label={t('openPlatforms.platformIdLabel')}
              labelClassName={requiredLabel}
              value={draft.id}
              template='{origin}/{route}/v1'
              placeholder={t('openPlatforms.platformIdPlaceholder')}
              invalid={invalid('id')}
              error={shown('id')}
              editHint={t('openPlatforms.platformIdEditHint')}
              onChange={(value) => patch({ id: value })}
            />
          ) : null}

          <div className='grid gap-2'>
            <Label htmlFor='platform-label' className={requiredLabel}>{t('openPlatforms.nameLabel')}</Label>
            <Input
              id='platform-label'
              value={draft.label}
              placeholder={t('openPlatforms.namePlaceholder')}
              aria-invalid={invalid('label') ? true : undefined}
              aria-describedby={
                shown('label') ? 'platform-label-problem' : undefined
              }
              onChange={(event) => {
                // 用户敲过的名字不再跟着类型走。

                patch({ label: event.target.value, labelEdited: true })
              }}
            />
            {shown('label') ? (
              <p
                id='platform-label-problem'
                className='text-xs text-destructive'
              >
                {shown('label')}
              </p>
            ) : null}
          </div>

          {/* 协议地址：API 开放平台按协议填 base，至少一个。插件平台不展示这一格。 */}
          {isPluginRow ? null : (
            <div className='grid gap-2'>
              {PROTOCOL_FIELDS.map(({ key, labelKey }) => (
                <div key={key} className='grid gap-2'>
                  <Label htmlFor={`platform-base-${key}`}>{t(labelKey)}</Label>
                  <Input
                    id={`platform-base-${key}`}
                    value={draft.bases[key]}
                    placeholder='https://api.example.com/v1'
                    aria-invalid={
                      basesApplicable && basesText !== null ? true : undefined
                    }
                    aria-describedby={
                      basesApplicable && basesText !== null && draft.basesEdited
                        ? 'platform-bases-problem'
                        : undefined
                    }
                    onChange={(event) =>
                      patch({
                        bases: { ...draft.bases, [key]: event.target.value },
                        basesEdited: true,
                      })
                    }
                  />
                </div>
              ))}
              {basesApplicable && basesText !== null && draft.basesEdited ? (
                <p id='platform-bases-problem' className='text-xs text-destructive'>
                  {basesText}
                </p>
              ) : null}
              {filledKeys.length === 2 ? (
                <div className='grid gap-2'>
                  <Label htmlFor='platform-default-protocol' className={requiredLabel}>
                    {t('openPlatforms.defaultProtocolLabel')}
                  </Label>
                  <Select
                    value={draft.defaultProtocol}
                    onValueChange={(value) =>
                      patch({ defaultProtocol: value, basesEdited: true })
                    }
                  >
                    <SelectTrigger
                      id='platform-default-protocol'
                      aria-label={t('openPlatforms.defaultProtocolLabel')}
                    >
                      <SelectValue placeholder={t('openPlatforms.defaultProtocolLabel')} />
                    </SelectTrigger>
                    <SelectContent>
                      {PROTOCOL_FIELDS.map(({ key }) => (
                        <SelectItem key={key} value={key}>
                          {key}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {defaultMissing ? (
                    <p className='text-xs text-destructive'>
                      {t('openPlatforms.defaultProtocolRequired')}
                    </p>
                  ) : null}
                </div>
              ) : filledKeys.length === 1 ? (
                <p className='text-xs text-muted-foreground'>
                  {t('openPlatforms.defaultProtocolAuto', {
                    protocol: effectiveDefaultProtocol,
                  })}
                </p>
              ) : null}
            </div>
          )}
          {/* 模型接口：可选整段地址；留空 = 默认（平台地址 + /models）。插件注册平台不提交该字段。 */}
          {isPluginRow ? null : (
            <div className='grid gap-2'>
              <Label htmlFor='platform-models-url'>
                {t('openPlatforms.modelsUrlLabel')}
              </Label>
              <Input
                id='platform-models-url'
                value={draft.modelsUrl ?? (platform as { modelsUrl?: string } | undefined)?.modelsUrl ?? ''}
                placeholder={t('openPlatforms.modelsUrlPlaceholder')}
                onChange={(event) => patch({ modelsUrl: event.target.value })}
              />
            </div>
          )}
          {/* api_key 选填格（新增开放平台时）：不填只建平台行；填了在同一次
              保存里连建账号并写入这把 key（前端连调三步，无新 RPC）。 */}
          {!editing && !isPluginRow ? (
            <div className='grid gap-2'>
              <Label htmlFor='platform-api-key'>
                {t('openPlatforms.apiKeyLabel')}
              </Label>
              <Input
                id='platform-api-key'
                type='password'
                value={draft.apiKey}
                placeholder={t('openPlatforms.apiKeyPlaceholder')}
                autoComplete='new-password'
                onChange={(event) => patch({ apiKey: event.target.value })}
              />
              <p className='text-xs text-muted-foreground'>
                {t('openPlatforms.apiKeyHint')}
              </p>
            </div>
          ) : null}

          {/* 注入头：开放平台展示该区域，插件注册平台不展示。
              顺序就是发送顺序，上行按钮改顺序，末尾追加新行，删光保存 = 清空。
              只查 name/value 非空，其余交给服务端拒并把机器码翻人话。 */}
          {isPluginRow ? null : (
            <div className='grid gap-2'>
              <Label>{t('openPlatforms.headersLabel')}</Label>
              <p className='text-xs text-muted-foreground'>
                {t('openPlatforms.headersHint')}
              </p>
              <div className='grid gap-2'>
                {draft.headers.map((header, index) => (
                  <div
                    key={index}
                    className='grid grid-cols-[1fr_1fr_auto_auto_auto] items-start gap-1'
                  >
                    <Input
                      aria-label={t('openPlatforms.headerName', { n: index + 1 })}
                      value={header.name}
                      placeholder='x-opencode-session'
                      onChange={(event) =>
                        changeHeader(index, 'name', event.target.value)
                      }
                    />
                    <Input
                      aria-label={t('openPlatforms.headerValue', { n: index + 1 })}
                      value={header.value}
                      placeholder='{session-id}'
                      onChange={(event) =>
                        changeHeader(index, 'value', event.target.value)
                      }
                    />
                    <button
                      type='button'
                      aria-label={t('openPlatforms.headerMoveUp', { n: index + 1 })}
                      disabled={index === 0}
                      onClick={() => moveHeader(index, -1)}
                      className='h-9 w-8 rounded-md border text-sm disabled:opacity-40'
                    >
                      ↑
                    </button>
                    <button
                      type='button'
                      aria-label={t('openPlatforms.headerMoveDown', {
                        n: index + 1,
                      })}
                      disabled={index === draft.headers.length - 1}
                      onClick={() => moveHeader(index, 1)}
                      className='h-9 w-8 rounded-md border text-sm disabled:opacity-40'
                    >
                      ↓
                    </button>
                    <button
                      type='button'
                      aria-label={t('openPlatforms.headerRemove', { n: index + 1 })}
                      onClick={() => removeHeader(index)}
                      className='h-9 w-8 rounded-md border text-sm'
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              {headersIncomplete ? (
                <p className='text-xs text-destructive'>
                  {t('openPlatforms.headersIncomplete')}
                </p>
              ) : null}
              <div>
                <Button variant='outline' size='sm' onClick={addHeader}>
                  {t('openPlatforms.headerAdd')}
                </Button>
              </div>
            </div>
          )}

          {/* 额度插件按平台地址自动匹配，不是能填的一格：没有控件也没有提示。
              匹配不到插件就是没有额度接口，账号的凭据里只有推理那一格。 */}

          {editing ? (
            <>
              {/* 模型目录不由用户管理：开放平台从上游拉取，插件注册平台的
                  目录归代码。两族都只留一句说清，没有开关也没有文本域。 */}
              {pluginPlatform ? (
                <p className='text-sm text-muted-foreground'>
                  {t('openPlatforms.catalogCodeOnly')}
                </p>
              ) : (
                <p className='text-sm text-muted-foreground'>
                  {t('openPlatforms.catalogPlatform')}
                </p>
              )}

              {/* 平台行级开关：所有平台行都可改，动过才往请求里带 enabled。 */}
              <div className='grid gap-2'>
                <div className='flex items-center gap-2'>
                  <Switch
                    id='platform-enabled'
                    checked={draft.enabled}
                    onCheckedChange={(checked) =>
                      patch({ enabled: checked, enabledEdited: true })
                    }
                  />
                  <Label htmlFor='platform-enabled'>
                    {t('openPlatforms.platformEnabledLabel')}
                  </Label>
                </div>
                <p className='text-xs text-muted-foreground'>
                  {t('openPlatforms.platformEnabledHint')}
                </p>
              </div>

              {/* 共性表：只有目录归上游的开放平台才有「平台没报的参数」这回事。
                  参数由插件注册信息提供，不展示该字段。 */}
              {pluginPlatform ? null : (
                <div className='grid gap-2'>
                  <div className='flex items-center gap-2'>
                    <Switch
                      id='platform-traits-from-common'
                      checked={draft.traitsFromCommon}
                      onCheckedChange={(checked) =>
                        patch({
                          traitsFromCommon: checked,
                          // 动过一次就算动过：再拨回来也是「明确关掉」，带 false。
                          traitsFromCommonEdited: true,
                        })
                      }
                    />
                    <Label htmlFor='platform-traits-from-common'>
                      {t('openPlatforms.traitsSwitch')}
                    </Label>
                  </div>
                  <p className='text-xs text-muted-foreground'>
                    {t('openPlatforms.traitsHint')}
                  </p>
                </div>
              )}
            </>
          ) : null}

          {error ? (
            <p role='alert' className='text-sm text-destructive'>
              {describeErrorText(error, i18n.t)}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)}>
            {t('openPlatforms.cancel')}
          </Button>
          <Button
            disabled={pending || (!editing && !chosen) || blocked}
            onClick={submit}
          >
            {editing ? t('openPlatforms.save') : t('openPlatforms.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * 弹窗里现在这几格。
 *
 * 改的时候从平台上取现在的值（整单提交要的就是它们）。
 */
function toDraft(platform?: Upstream): Draft {
  if (!platform) {
    return {
      id: '',
      label: '',
      labelEdited: false,
      bases: { responses: '', messages: '' },
      defaultProtocol: '',
      basesEdited: false,
      enabled: true,
      enabledEdited: false,
      // 空串：清单到手后由上面那个 effect 选第一条。
      choice: '',
      // 新增没有平台行，这一格没有意义（界面上也不摆）。
      traitsFromCommon: false,
      traitsFromCommonEdited: false,
      // 新增：还没配注入头，模板可以在选模板那一步预填。
      headers: [],
      apiKey: '',
    }
  }
  return {
    id: platform.id,
    label: platform.label,
    // 平台上的名字是用户的值（改平台没有类型这一格，也没人换它）。
    labelEdited: true,
    bases: {
      responses: platform.bases?.responses ?? '',
      messages: platform.bases?.messages ?? '',
    },
    // 改平台时默认协议草稿从当前值起步：动过 bases 才往请求里带这一组。
    defaultProtocol: platform.defaultProtocol ?? '',
    basesEdited: false,
    // 平台开关：服务端那一格直接摆，没动过不往请求里带。
    enabled: platform.platformEnabled === true,
    enabledEdited: false,
    // 改平台时方言草稿从当前值起步：没改就不往请求里带 kind。
    choice: platform.kind,
    // 还没动过：提交时不带这一格。
    traitsFromCommon: traitsFromCommonOf(platform),
    traitsFromCommonEdited: false,
    // 改平台：从服务端返回的模板回填（用户删光保存后这里就是空）。
    headers: platform.headers.map((item) => ({
      name: item.name,
      value: item.value,
    })),
    apiKey: '',
  }
}

/**
 * 平台上这一格现在开着没有。
 *
 * 老服务端（或老库）的平台上没有这一格：那时按关显示 —— 这一格说是 true 才是
 * 开着，其余（false、缺失）都算关。
 */
function traitsFromCommonOf(platform: Upstream): boolean {
  return platform.traitsFromCommon === true
}
