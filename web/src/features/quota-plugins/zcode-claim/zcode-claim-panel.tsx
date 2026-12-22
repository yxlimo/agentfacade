import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { Account } from '@/gen/agentfacade/admin/v1/admin_pb'
import {
  useClaimManual,
  useZcodeClaimStatus,
} from '@/features/quota-plugins/zcode-claim/api'
import type {
  ZcodeClaimOfferEntry,
  ZcodeClaimStatusOut,
} from '@/features/quota-plugins/zcode-claim/api'
import { runTracelessVerification } from '@/features/quota-plugins/zcode-claim/aliyun-captcha'
import {
  wordingOf,
  wordingOfCaptcha,
} from '@/features/quota-plugins/zcode-claim/wording'
import type { ClaimWording } from '@/features/quota-plugins/zcode-claim/wording'

/**
 * ZCode 插件页专属领取面板：在插件列表页的 ZCode 行下面。
 *
 * 领取是插件的动作而不是平台行上的事：平台行不再摆领取按钮，
 * 领取面收在这里，按账号各一份状态。验证码只在操作者的浏览器里跑，
 * 参数（脚本地址、场景、前缀、区域、语言）全部来自 claimStatus 的配置。
 */

/** 验证码配置齐不齐：只认无感提供方且脚本/场景/前缀都全。 */
function captchaUsable(status: ZcodeClaimStatusOut): boolean {
  const { provider, params } = status.captcha
  return (
    provider === 'aliyun-traceless' &&
    params.scriptUrl !== '' &&
    params.sceneId !== '' &&
    params.prefix !== ''
  )
}

function ZcodeOfferRow({
  entry,
  status,
  busy,
  onClaim,
}: {
  entry: ZcodeClaimOfferEntry
  status: ZcodeClaimStatusOut
  busy: boolean
  onClaim: (entry: ZcodeClaimOfferEntry, selector: { element: string; button: string }) => Promise<void>
}) {
  const { t } = useTranslation()
  // 每份投放一对容器/按钮节点，id 用 React 的 useId 保证同页不撞。
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const elementId = `zcode-claim-${uid}-element`
  const buttonId = `zcode-claim-${uid}-button`
  const usable = captchaUsable(status)
  return (
    <div className='flex flex-wrap items-center gap-2'>
      <span className='min-w-0 flex-1 truncate text-sm'>
        {entry.title || entry.id}
      </span>
      {entry.claimed ? (
        <span className='text-xs text-muted-foreground'>
          {t('quotaPlugins.zcodeClaimClaimedMark')}
        </span>
      ) : (
        <>
          <div id={elementId} aria-hidden='true' />
          <Button
            type='button'
            size='sm'
            id={buttonId}
            disabled={busy || !usable}
            onClick={() =>
              void onClaim(entry, {
                element: `#${elementId}`,
                button: `#${buttonId}`,
              })
            }
          >
            {busy ? <Loader2 className='animate-spin' /> : null}
            {busy
              ? t('quotaPlugins.zcodeClaimClaiming')
              : t('quotaPlugins.zcodeClaimClaim')}
          </Button>
        </>
      )}
    </div>
  )
}

function ZcodeAccountClaim({
  account,
  enabled,
}: {
  account: Account
  enabled: boolean
}) {
  const { t } = useTranslation()
  const status = useZcodeClaimStatus(account.id, enabled)
  const claim = useClaimManual()
  const [result, setResult] = useState<ClaimWording | null>(null)
  const [busy, setBusy] = useState(false)

  const runClaim = async (
    entry: ZcodeClaimOfferEntry,
    selector: { element: string; button: string }
  ) => {
    const data = status.data
    if (!data) return
    setResult(null)
    setBusy(true)
    try {
      const params = data.captcha.params
      const verification = await runTracelessVerification({
        scriptUrl: params.scriptUrl,
        sceneId: params.sceneId,
        prefix: params.prefix,
        region: params.region,
        language: params.language,
        element: selector.element,
        button: selector.button,
      })
      if (!verification.ok) {
        setResult(wordingOfCaptcha(verification.stage, t))
        return
      }
      let wording: ClaimWording
      try {
        const answer = await claim.mutateAsync({
          accountId: account.id,
          offer: entry.offer,
          provider: data.captcha.provider,
          token: verification.param,
          region: params.region,
        })
        wording = wordingOf(answer, t)
      } catch {
        // 动作调不通或回包解析不出来：不冒充任何 outcome。
        wording = { text: t('quotaPlugins.zcodeClaimInvalidResponse'), error: true }
        setResult(wording)
        return
      }
      if (verification.interactive) {
        wording = {
          ...wording,
          text: [t('quotaPlugins.zcodeInteractiveNotice'), wording.text].join(
            t('quotaPlugins.zcodeNoticeJoin')
          ),
        }
      }
      setResult(wording)
    } finally {
      setBusy(false)
    }
  }

  const data = status.data
  const offers = (data?.offers ?? [])
    .slice()
    .sort((a, b) => a.priority - b.priority)

  return (
    <div className='grid gap-2 rounded-md border px-3 py-2'>
      <div className='text-sm font-medium'>{account.alias || account.id}</div>
      {status.isPending ? (
        <p className='flex items-center gap-2 text-sm text-muted-foreground'>
          <Loader2 className='size-4 animate-spin' />
        </p>
      ) : status.isError ? (
        <p className='text-sm text-destructive'>
          {status.error instanceof Error &&
          status.error.message.includes('invalid zcode claim response')
            ? t('quotaPlugins.zcodeClaimInvalidResponse')
            : t('quotaPlugins.zcodeClaimLoadFailed')}
        </p>
      ) : data && !data.ok ? (
        <p className='text-sm text-destructive'>{data.message}</p>
      ) : data ? (
        <>
          {offers.length === 0 ? (
            <p className='text-sm text-muted-foreground'>
              {t('quotaPlugins.zcodeClaimNothingClaimable')}
            </p>
          ) : (
            <>
              {offers.map((entry) => (
                <ZcodeOfferRow
                  key={entry.id}
                  entry={entry}
                  status={data}
                  busy={busy}
                  onClaim={runClaim}
                />
              ))}
              {!captchaUsable(data) &&
              offers.some((entry) => !entry.claimed) ? (
                <p className='text-sm text-muted-foreground'>
                  {t('quotaPlugins.zcodeClaimCaptchaUnavailable')}
                </p>
              ) : null}
            </>
          )}
        </>
      ) : null}
      {result ? (
        <p
          className={
            result.error
              ? 'text-sm text-destructive'
              : 'text-sm text-muted-foreground'
          }
        >
          {result.text}
        </p>
      ) : null}
    </div>
  )
}

/** ZCode 行下的领取面板：插件停用或没有匹配账号时给空态。 */
export function ZcodeClaimPanel({
  accounts,
  active,
}: {
  accounts: Account[]
  active: boolean
}) {
  const { t } = useTranslation()
  return (
    <div className='grid gap-3'>
      <div className='text-sm font-medium'>
        {t('quotaPlugins.zcodeClaimTitle')}
      </div>
      {!active ? (
        <p className='text-sm text-muted-foreground'>
          {t('quotaPlugins.zcodeClaimOff')}
        </p>
      ) : accounts.length === 0 ? (
        <p className='text-sm text-muted-foreground'>
          {t('quotaPlugins.zcodeClaimNoAccounts')}
        </p>
      ) : (
        accounts.map((account) => (
          <ZcodeAccountClaim key={account.id} account={account} enabled />
        ))
      )}
    </div>
  )
}
