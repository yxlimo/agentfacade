import { create } from '@bufbuild/protobuf'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { InvokePluginActionRequestSchema } from '@/gen/agentfacade/admin/v1/admin_pb'
import { useAdminClient } from '@/features/auth/client-provider'
import type { AdminClient } from '@/features/auth/client-provider'
import { queryKeys } from '@/lib/query-keys'
import { invalidateServerData } from '@/lib/server-data'

/**
 * ZCode 插件页领取面板的数据层。
 *
 * 领取是插件的一个动作（actions.claimStatus / actions.claimManual），面板只经
 * 网关的通用 InvokePluginAction 调用：不认插件 id 以外的任何插件身份，
 * 也不再有领取专用的 RPC。动作结果是一段 output_json，形状由插件定，
 * 这里的解析函数就是面板与插件之间的契约：解析不出来当错误处理，
 * 绝不把一段坏回包当成某个 outcome 来播报。
 */

const PLUGIN_ID = 'zcode'
const CLAIM_STATUS_ACTION = 'claimStatus'
const CLAIM_MANUAL_ACTION = 'claimManual'

/** 验证码配置：脚本地址与场景参数都由插件给，面板不写死。 */
export interface ZcodeCaptchaConfig {
  provider: string
  params: {
    scriptUrl: string
    sceneId: string
    prefix: string
    region: string
    language: string
  }
}

/** 一份可领投放。offer 是领的时候原样交回去的那份引子。 */
export interface ZcodeClaimOfferEntry {
  id: string
  title: string
  priority: number
  claimed: boolean
  offer: { planId: string; campaignId: string }
}

/** claimStatus 动作的结果形状。 */
export interface ZcodeClaimStatusOut {
  ok: boolean
  message: string
  claimable: boolean
  offers: ZcodeClaimOfferEntry[]
  captcha: ZcodeCaptchaConfig
}

/** claimManual 动作的结果形状。outcome 是插件的枚举字符串，面板不预设全集。 */
export interface ZcodeClaimManualOut {
  ok: boolean
  outcome: string
  message: string
  title: string
  effectiveAtMs: number | null
  upstreamMessage: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (value === undefined) return ''
  if (typeof value !== 'string') {
    throw new Error(`invalid zcode claim response: ${key} is not a string`)
  }
  return value
}

function boolField(record: Record<string, unknown>, key: string): boolean {
  const value = record[key]
  if (value === undefined) return false
  if (typeof value !== 'boolean') {
    throw new Error(`invalid zcode claim response: ${key} is not a boolean`)
  }
  return value
}

function parseJsonObject(outputJson: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(outputJson)
  } catch {
    throw new Error('invalid zcode claim response: not JSON')
  }
  if (!isRecord(parsed)) {
    throw new Error('invalid zcode claim response: not an object')
  }
  return parsed
}

/**
 * 解析 claimStatus 的回包。坏 JSON、顶层不是对象、字段类型不对都抛错：
 * 调用方按「领取状态加载失败」处理，不把坏回包渲染成「没有可领的」。
 */
export function parseClaimStatus(outputJson: string): ZcodeClaimStatusOut {
  const root = parseJsonObject(outputJson)
  const offersValue = root.offers
  if (offersValue !== undefined && !Array.isArray(offersValue)) {
    throw new Error('invalid zcode claim response: offers is not an array')
  }
  const offers: ZcodeClaimOfferEntry[] = (offersValue ?? []).map((entry) => {
    if (!isRecord(entry)) {
      throw new Error('invalid zcode claim response: offer is not an object')
    }
    const offer = entry.offer
    if (!isRecord(offer)) {
      throw new Error('invalid zcode claim response: offer.offer is not an object')
    }
    return {
      id: stringField(entry, 'id'),
      title: stringField(entry, 'title'),
      priority:
        typeof entry.priority === 'number' && Number.isFinite(entry.priority)
          ? entry.priority
          : 0,
      claimed: boolField(entry, 'claimed'),
      offer: {
        planId: stringField(offer, 'planId'),
        campaignId: stringField(offer, 'campaignId'),
      },
    }
  })
  const captchaValue = root.captcha
  const captchaRecord = isRecord(captchaValue) ? captchaValue : {}
  const paramsValue = captchaRecord.params
  const paramsRecord = isRecord(paramsValue) ? paramsValue : {}
  return {
    ok: boolField(root, 'ok'),
    message: stringField(root, 'message'),
    claimable: boolField(root, 'claimable'),
    offers,
    captcha: {
      provider: stringField(captchaRecord, 'provider'),
      params: {
        scriptUrl: stringField(paramsRecord, 'scriptUrl'),
        sceneId: stringField(paramsRecord, 'sceneId'),
        prefix: stringField(paramsRecord, 'prefix'),
        region: stringField(paramsRecord, 'region'),
        language: stringField(paramsRecord, 'language'),
      },
    },
  }
}

/**
 * 解析 claimManual 的回包。outcome 不认识的字符串原样透传（文案层落到
 * 「结果未知」）；坏 JSON / 结构不对抛错，调用方按无效响应播报，
 * 不冒充任何 outcome。
 */
export function parseClaimManual(outputJson: string): ZcodeClaimManualOut {
  const root = parseJsonObject(outputJson)
  const effectiveAt = root.effectiveAtMs
  if (
    effectiveAt !== undefined &&
    effectiveAt !== null &&
    (typeof effectiveAt !== 'number' || !Number.isFinite(effectiveAt))
  ) {
    throw new Error('invalid zcode claim response: effectiveAtMs is not a number')
  }
  return {
    ok: boolField(root, 'ok'),
    outcome: stringField(root, 'outcome'),
    message: stringField(root, 'message'),
    title: stringField(root, 'title'),
    effectiveAtMs: typeof effectiveAt === 'number' ? effectiveAt : null,
    upstreamMessage: stringField(root, 'upstreamMessage'),
  }
}

async function invokeAction(
  client: AdminClient,
  accountId: string,
  action: string,
  input: unknown
): Promise<string> {
  const response = await client.invokePluginAction(
    create(InvokePluginActionRequestSchema, {
      pluginId: PLUGIN_ID,
      accountId,
      action,
      inputJson: JSON.stringify(input ?? {}),
    })
  )
  return response.outputJson
}

/**
 * 一个账号的领取状态：投放与验证码配置都在这一份里。
 * 配置不全时面板不给领取按钮——「不知道能不能领」不等于「没有可领的」。
 */
export function useZcodeClaimStatus(accountId: string, enabled: boolean) {
  const client = useAdminClient()
  return useQuery({
    queryKey: queryKeys.quotaPlugins.zcodeClaim.of(accountId),
    queryFn: async (): Promise<ZcodeClaimStatusOut> =>
      parseClaimStatus(
        await invokeAction(client, accountId, CLAIM_STATUS_ACTION, {})
      ),
    enabled,
  })
}

export interface ClaimManualInput {
  accountId: string
  offer: { planId: string; campaignId: string }
  provider: string
  token: string
  region: string
}

/**
 * 领一次。token 由浏览器里的无感校验给出，是一次性的。
 * 领完让领取状态与额度一起失效：状态要变「已领取」，额度真的变了。
 */
export function useClaimManual() {
  const client = useAdminClient()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: ClaimManualInput): Promise<ZcodeClaimManualOut> =>
      parseClaimManual(
        await invokeAction(client, input.accountId, CLAIM_MANUAL_ACTION, {
          offer: input.offer,
          challenge: {
            provider: input.provider,
            token: input.token,
            region: input.region,
          },
        })
      ),
    onSettled: () => {
      invalidateServerData(queryClient, 'pluginZcodeClaim', 'quotas')
    },
  })
}
