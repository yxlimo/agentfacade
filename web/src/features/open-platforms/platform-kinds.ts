import type { PlatformKind } from '@/gen/agentfacade/admin/v1/admin_pb'
import { describeErrorText } from '@/lib/errors'
import i18n from '@/lib/i18n'

/**
 * 建平台时能选的类型（方言）清单的状态。
 *
 * 清单是服务端登记的：面板不问「能建哪几种」，问清单。服务端将来加一种方言，
 * 面板不改就跟着多一项。
 */
export type PlatformKindList =
  /** 还在加载。 */
  | { status: 'pending' }
  /** 取不到：带着服务端/传输层给的那句话。 */
  | { status: 'error'; message: string }
  /** 到手了：服务端给的这一份，顺序照服务端。 */
  | { status: 'ready'; kinds: PlatformKind[] }

/** 把查询的三档收成一份清单状态。 */
export function platformKindsFrom(query: {
  /** 查询还在加载（还没有数据）。 */
  isPending: boolean
  /** 查询失败了。 */
  isError: boolean
  /** 失败的原因。 */
  error: unknown
  /** 到手时的全部类型。 */
  kinds?: PlatformKind[]
}): PlatformKindList {
  if (query.isPending) return { status: 'pending' }
  if (query.isError) {
    return { status: 'error', message: describeErrorText(query.error, i18n.t) }
  }
  return { status: 'ready', kinds: query.kinds ?? [] }
}

/**
 * 这一条是不是插件注册的平台（kind 清单里 category 为 plugin 的那一类）。
 * API 开放平台是唯一一条 category 为 open、kind 为 api 的条目。
 */
export function isPluginPlatformKind(item: PlatformKind): boolean {
  return item.category === 'plugin'
}

/** 这一条是不是 API 开放平台（kind 清单里 category 为 open 的那一类）。 */
export function isApiPlatformKind(item: PlatformKind): boolean {
  return item.category === 'open'
}

/**
 * 下拉里这一条的身份：就是 kind 本身。
 * 插件 manifest 的每个 platforms 条目有自己的 kind，平台行由 kind 标识。
 */
export function platformKindValue(item: PlatformKind): string {
  return item.kind
}

/** 这个平台是哪一条插件注册平台；对不上返回 undefined。 */
export function pluginPlatformPresetOf(
  list: PlatformKindList,
  platform: { id: string; kind: string }
): PlatformKind | undefined {
  if (list.status !== 'ready') return undefined
  return list.kinds.find(
    (item) => isPluginPlatformKind(item) && item.kind === platform.kind
  )
}

/** 清单里这一条类型。清单没到手、或者没有这一条，都是 undefined。 */
function findKind(
  list: PlatformKindList,
  kind: string
): PlatformKind | undefined {
  if (list.status !== 'ready') return undefined
  return list.kinds.find((item) => item.kind === kind)
}

/**
 * 「类型：xxx」这一行摆什么，不摆就返回 null。
 */
export function platformKindReadout(
  list: PlatformKindList,
  platform: { id: string; kind: string }
): string | null {
  const kind = platform.kind
  if (!kind) return null
  if (list.status !== 'ready') return null
  const preset = pluginPlatformPresetOf(list, platform)
  if (preset) return preset.label
  return findKind(list, kind)?.label || kind
}

/**
 * 清单还没到手的那句话：加载中 / 取不到（带原因）。到手后是 null。
 *
 * 下拉框下面那行提示与刷新按钮的禁用原因都从这里取。
 */
function listNotice(list: PlatformKindList): string | null {
  switch (list.status) {
    case 'pending':
      return i18n.t('openPlatforms.kindsPending')
    case 'error':
      return i18n.t('openPlatforms.kindsErrorHint', { message: list.message })
    default:
      return null
  }
}

/**
 * 清单现在怎么了：三档各一句。
 *
 *   pending            还在加载（就是那整句，不要补的）
 *   error              取不到，`hint` 补上原因
 *   到手但一条也没有     没有能选的类型（服务端一个都没给，不是还在加载）
 *   到手且有得选        null：那时候要说的不是「清单怎么了」
 *
 * `placeholder` 是下拉框里那一行字，`hint` 是格子下面补的那行。两处从这一处
 * 取，不会一处说「没有能选」一处说「还在加载」。
 */
function kindNotice(
  list: PlatformKindList
): { placeholder: string; hint: string | null } | null {
  switch (list.status) {
    case 'pending':
      return { placeholder: i18n.t('openPlatforms.kindsPending'), hint: null }
    case 'error':
      return {
        placeholder: i18n.t('openPlatforms.kindsError'),
        hint: listNotice(list),
      }
    default:
      return list.kinds.length === 0
        ? { placeholder: i18n.t('openPlatforms.kindsEmpty'), hint: null }
        : null
  }
}

/** 下拉框里那一行占位：清单还没得选的时候写它。 */
export function platformKindPlaceholder(
  list: PlatformKindList
): string | undefined {
  return kindNotice(list)?.placeholder
}

/** 格子下面补的那行：取不到的时候带上原因，其余到手了就没有这行。 */
export function platformKindHint(list: PlatformKindList): string | null {
  return kindNotice(list)?.hint ?? null
}

/**
 * 这一行摆不摆刷新模型目录按钮。
 *
 * 判据只有一个：服务端的 `manualRefreshDisabled`。开放平台与插件平台的目录
 * 都由宿主刷新；这一格为 true（插件 manifest 声明禁止手动刷新，或宿主标记
 * 不可手动刷新）时不摆按钮。
 */
export function refreshModelsControl(upstream: {
  manualRefreshDisabled: boolean
}): boolean {
  return upstream.manualRefreshDisabled !== true
}
