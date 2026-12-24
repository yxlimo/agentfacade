/**
 * 新增/修改平台时能提前挡下的那几件错。
 *
 * 服务端那套校验（`lib/platform/open-platforms.ts` 的 checkId / checkBaseUrl / 名字）
 * 是兜底：别的客户端、并发、旧面板都会碰到。面板这一层的判据要做到「正常点
 * 击点不出错」—— 用户填的时候就把话说清，保存按钮灰着，请求根本不发。
 *
 * 判据只用面板手头有的东西：平台列表（id 与账号 id）、填的那几格。没有一项
 * 是猜的；猜不出来的一律不拦，让服务端说。
 */

/** 网关自己用的路径段：平台 id 不能是这些（与 lib/platform/open-platforms.ts 的 RESERVED_IDS 一份）。 */
const RESERVED_IDS = ['v1', 'admin', 'health', 'healthz', 'metrics']

/** 平台 id 的字面：小写字母与数字开头，后面是它们与连字符（与 lib/platform/open-platforms.ts 同一份）。 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/
/** 复合域名后缀：去掉这两段，例如 example.co.uk、example.com.cn。 */
const COMPOUND_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au', 'co.au',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp',
  'co.kr', 'or.kr', 'ac.kr',
  'com.br', 'com.tw', 'com.hk', 'com.sg', 'co.nz', 'com.mx',
  'co.in', 'com.ar', 'com.tr', 'co.za',
])

/**
 * 去掉域名后缀，只留主机名里有区分意义的部分。
 *
 * IP 与 localhost 原样保留；www 已在调用前去掉。最后一段是字母域名后缀
 * （.com/.ai/.vip/.cn 等）就去掉，复合后缀（.co.uk/.com.cn 等）去两段；
 * 没有点的主机名（intranet 之类）不误删。
 */
function stripDomainSuffix(host: string): string {
  if (!host || host === 'localhost') return host
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return host
  if (host.includes(':')) return host
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 1) return host
  const last = parts[parts.length - 1]
  const lastTwo = parts.slice(-2).join('.')
  const secondLast = parts[parts.length - 2]
  if (
    COMPOUND_SUFFIXES.has(lastTwo) ||
    (/^(com|net|org|co|ac|gov)$/.test(secondLast) && /^[a-z]{2}$/.test(last))
  ) {
    return parts.slice(0, -2).join('.')
  }
  if (/^[a-z]{2,24}$/.test(last)) {
    return parts.slice(0, -1).join('.')
  }
  return host
}

/**
 * 从平台地址生成一个能用的平台 id。
 *
 * 新增弹窗不摆 id 那一格：它只是请求路径里的一段，按域名起一个就够。规则与
 * `platformIdProblem` 同一套（小写字母、数字、连字符，1..31 位，首字符是字母或
 * 数字），并跳过网关自用、已有平台、已有账号的名字；撞上就加数字后缀。
 *
 * 地址解析不出域名时用稳定的兜底 `platform`（不拿随机数：同一个表单两次打开
 * 该是同一个值）。
 */
export function platformIdFromBaseUrl(
  baseUrl: string,
  takenIds: readonly string[] = [],
  accountIds: readonly string[] = []
): string {
  const used = new Set([...RESERVED_IDS, ...takenIds, ...accountIds])
  let host = ''
  try {
    host = new URL(baseUrl.trim()).hostname.toLowerCase()
  } catch {
    host = ''
  }
  if (host.startsWith('www.')) host = host.slice(4)
  host = stripDomainSuffix(host)
  let stem = host
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31)
    // 截断可能留下结尾的连字符。
    .replace(/-+$/, '')
  if (!ID_PATTERN.test(stem)) stem = 'platform'
  if (!used.has(stem)) return stem
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`
    const head = stem
      .slice(0, 31 - suffix.length)
      .replace(/-+$/, '')
    const candidate = `${head}${suffix}`
    if (!used.has(candidate)) return candidate
  }
}
import i18n from '@/lib/i18n'

/** 哪一格有问题。跟界面上的格子一一对应。 */
export type PlatformField = 'id' | 'label' | 'baseUrl'

/** 一格一条：问题就一句话。 */
export type PlatformProblems = Partial<Record<PlatformField, string>>

/** 三格「没填」的那句话：行内提示与页脚那份「还差什么」取同一份。 */
const MISSING_KEYS = {
  id: 'openPlatforms.missingId',
  label: 'openPlatforms.missingLabel',
  baseUrl: 'openPlatforms.missingBaseUrl',
} as const satisfies Readonly<Record<PlatformField, string>>

export function missingText(field: PlatformField): string {
  return i18n.t(MISSING_KEYS[field])
}

/**
 * 这一格填的 id 有什么不对。没填、格式、网关自用、账号名、已被占用，各一句。
 *
 * `takenIds` 是表里现有的平台 id（改平台时不把自己算进来），`accountIds` 是
 * 全部账号 id：两边的命名空间是同一个，撞了面板分不清查的是谁。
 */
export function platformIdProblem(input: {
  id: string
  takenIds: readonly string[]
  accountIds: readonly string[]
}): string | null {
  const id = input.id.trim()
  if (!id) return missingText('id')
  if (!ID_PATTERN.test(id)) return i18n.t('openPlatforms.idFormat')
  if (RESERVED_IDS.includes(id)) return i18n.t('openPlatforms.idReserved')
  if (input.accountIds.includes(id)) return i18n.t('openPlatforms.idAccountName')
  if (input.takenIds.includes(id)) return i18n.t('openPlatforms.idTaken')
  return null
}

/**
 * 地址那一格有什么不对。
 *
 * 判法就是「能不能当一个网址解析」加上「协议是不是 http(s)、有没有主机」——
 * 与网关那一侧同一个意思。这里只判、不改写：用户填的地址原样保存，面板不替
 * 他补斜杠、也不替他改路径。
 */
export function baseUrlProblem(value: string): string | null {
  const baseUrl = value.trim()
  if (!baseUrl) return missingText('baseUrl')
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return i18n.t('openPlatforms.badUrl')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return i18n.t('openPlatforms.badUrl')
  }
  if (!url.hostname) return i18n.t('openPlatforms.badUrl')
  return null
}

/**
 * 这一份草稿提交前有什么不对。
 *
 * 只判界面上此刻摆着的那几格：`undefined` 表示这一格不摆（不判），空串表示
 * 摆了但没填（要报）。插件注册平台的 id 与地址由注册信息提供，那两格不摆；
 * 改平台时 id 改不了，也不判。
 */
export function platformProblems(input: {
  /** 平台 id：改平台时 id 改不了，传 undefined 跳过这一格。 */
  id?: string
  label: string
  /** 地址：插件注册平台由注册信息提供地址，传 undefined 跳过这一格。 */
  baseUrl?: string
  takenIds: readonly string[]
  accountIds: readonly string[]
}): PlatformProblems {
  const problems: PlatformProblems = {}
  if (input.id !== undefined) {
    const id = platformIdProblem({
      id: input.id,
      takenIds: input.takenIds,
      accountIds: input.accountIds,
    })
    if (id) problems.id = id
  }
  if (!input.label.trim()) problems.label = missingText('label')
  if (input.baseUrl !== undefined) {
    const baseUrl = baseUrlProblem(input.baseUrl)
    if (baseUrl) problems.baseUrl = baseUrl
  }
  return problems
}

/** API 开放平台支持的协议 key：responses 是 OpenAI 兼容，messages 是 Anthropic 兼容。 */
export const PROTOCOL_KEYS = ['responses', 'messages'] as const

export type ProtocolKey = (typeof PROTOCOL_KEYS)[number]

/** 两个协议 base 输入框的草稿原文。 */
export type BasesDraft = Record<ProtocolKey, string>

/** 协议是否有效：只收已知的两个 key。 */
export function isProtocolKey(value: string): value is ProtocolKey {
  return (PROTOCOL_KEYS as readonly string[]).includes(value)
}

/** 草稿里填了的 base（去空白、丢掉空的那个 key）。 */
export function filledBases(draft: BasesDraft): Partial<Record<ProtocolKey, string>> {
  const out: Partial<Record<ProtocolKey, string>> = {}
  for (const key of PROTOCOL_KEYS) {
    const value = draft[key].trim()
    if (value) out[key] = value
  }
  return out
}

/**
 * 这份 bases 的默认协议。
 *
 * 选中的那个还在 bases 里就用选中的；只填了一个时自动用那一个；
 * 两个都填了又没选、或者选中的那个已经被删掉，就返回空串（必须让用户选）。
 */
export function resolveDefaultProtocol(
  bases: Partial<Record<ProtocolKey, string>>,
  chosen: string
): string {
  const keys = Object.keys(bases)
  if (chosen && keys.includes(chosen)) return chosen
  if (keys.length === 1) return keys[0]
  return ''
}

/** bases 那两格提交前有什么不对。都对返回 null。 */
export function basesProblem(draft: BasesDraft): string | null {
  const bases = filledBases(draft)
  const keys = Object.keys(bases)
  if (keys.length === 0) return i18n.t('openPlatforms.basesMissing')
  for (const key of keys as ProtocolKey[]) {
    const problem = baseUrlProblem(bases[key] ?? '')
    if (problem) return problem
  }
  return null
}
