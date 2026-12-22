import type { TFunction } from 'i18next'
import type { ZcodeClaimManualOut } from '@/features/quota-plugins/zcode-claim/api'
import type { CaptchaFailureStage } from '@/features/quota-plugins/zcode-claim/aliyun-captcha'

/**
 * 领取的结论怎么说人话。outcome 是插件的字符串枚举，面板只认它说过的
 * 那几种；不认识的一律落「结论未知」——绝不把没见过的结论播报成成功或失败。
 */
export interface ClaimWording {
  /** 摆给操作者看的那句话。 */
  text: string
  /** 是错误吗？already / no_offer / 未知都不是错误。 */
  error: boolean
}

/** 整毫秒 → `HH:00 生效`。没给（null）就不带这一截。 */
function effectiveText(ms: number | null, t: TFunction): string {
  if (ms === null || ms <= 0) return ''
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return t('quotaPlugins.zcodeClaimEffectiveAt', {
    time: `${String(date.getHours()).padStart(2, '0')}:00`,
  })
}

/** claimManual 的结果 → 面板文案。 */
export function wordingOf(result: ZcodeClaimManualOut, t: TFunction): ClaimWording {
  switch (result.outcome) {
    case 'claimed': {
      const plan = result.title ? `「${result.title}」` : ''
      const at = effectiveText(result.effectiveAtMs, t)
      // 有名字、有时刻就都带上；缺哪一样都不替插件编。
      const detail = [plan, at].filter(Boolean).join('，')
      return {
        text: t('quotaPlugins.zcodeClaimClaimed', {
          detail: detail ? t('quotaPlugins.zcodeClaimClaimedDetail', { detail }) : '',
        }),
        error: false,
      }
    }
    case 'already':
      return { text: t('quotaPlugins.zcodeClaimAlready'), error: false }
    case 'captcha_rejected':
      return { text: t('quotaPlugins.zcodeClaimCaptchaRejected'), error: true }
    case 'no_offer':
      return { text: t('quotaPlugins.zcodeClaimNoOffer'), error: false }
    case 'failed':
      return {
        text: result.upstreamMessage
          ? t('quotaPlugins.zcodeClaimFailed', { message: result.upstreamMessage })
          : t('quotaPlugins.zcodeClaimFailedPlain'),
        error: true,
      }
    default:
      // 不认识的 outcome：只说不知道，不说成功也不说失败。
      return { text: t('quotaPlugins.zcodeClaimUnknown'), error: false }
  }
}

/** 浏览器这一步（还没发领取请求）失败怎么说。 */
export function wordingOfCaptcha(
  stage: CaptchaFailureStage,
  t: TFunction
): ClaimWording {
  switch (stage) {
    case 'script':
      return { text: t('quotaPlugins.zcodeClaimScriptFail'), error: true }
    case 'init':
      return { text: t('quotaPlugins.zcodeClaimInitFail'), error: true }
    case 'timeout':
      // 等不到结果 ≠ 校验没过。
      return { text: t('quotaPlugins.zcodeClaimTimeout'), error: false }
    case 'device':
    case 'verification':
      return { text: t('quotaPlugins.zcodeClaimCaptchaRejected'), error: true }
  }
}
