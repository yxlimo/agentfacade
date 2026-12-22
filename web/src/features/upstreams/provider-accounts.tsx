import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { KeyRound, LogIn, Stethoscope, Trash2 } from 'lucide-react'
import { EmptyState, ErrorState, LoadingState } from '@/components/async-state'
import { DragSortList } from '@/components/drag-sort-list'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useAllCredentials } from '@/features/accounts/api'
import { InferenceTestDialog } from '@/features/accounts/inference-test-dialog'
import { ProviderAliasCell } from '@/features/upstreams/provider-alias'
import { accountDisplayName } from '@/features/upstreams/account-name'
import type { ProviderKeyAccess } from '@/features/accounts/provider-key-fields'
import { QuotaSummary } from '@/features/balance/quota'
import { targetWeight } from '@/features/models/model-dialog'
import { formatDateTime } from '@/lib/format'
import { credentialKindLabel } from '@/lib/credential-kind'
import type {
  Account,
  Credential,
  UpstreamState,
} from '@/gen/agentfacade/admin/v1/admin_pb'
import type { zh } from '@/lib/i18n/catalogs/zh'

type DictKey = keyof typeof zh

/**
 * 账号状态的文案。
 *
 * 账号这一层说的是「登录了没有」，凭据那一层说的是「这一条还能不能用」—— 同
 * 一个状态词，两层的话不一样。
 */
const ACCOUNT_STATUS_KEYS: Record<string, DictKey> = {
  usable: 'upstreams.accountUsable',
  missing: 'upstreams.accountMissing',
  expired: 'upstreams.credentialExpired',
  error: 'upstreams.accountError',
}

function accountStatusLabels(t: TFunction): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of Object.keys(ACCOUNT_STATUS_KEYS)) {
    result[key] = t(ACCOUNT_STATUS_KEYS[key])
  }
  return result
}

/**
 * 冷却原因：后端给的是英文词（refused 这类），换成看得懂的词。
 *
 * 只登记已经约定好说法的那几个；其余原样返回 —— 认不出的值本身就是后端要
 * 收敛的信号，包一层「未知原因」反而把事实藏起来。
 * 平台行与模型目标也用这一份映射，别再抄第二份。
 */
const COOLDOWN_REASON_KEYS: Record<string, DictKey> = {
  refused: 'upstreams.cooldownReasonRefused',
}

export function cooldownReasonLabel(reason: string, t: TFunction): string {
  const key = COOLDOWN_REASON_KEYS[reason]
  return key ? t(key) : reason
}

/**
 * 这条凭据是不是一份不能用了的会话。
 *
 * 只有会话类的凭据要重新授权：key 失效了是换一把 key 的事，重新登录解决不了。
 * 会话是好的（有可用令牌）时也不需要——服务会按自己的节奏换令牌，不等人点。
 */
function needsRelogin(credential: Credential): boolean {
  return credential.kind === 'session' && credential.status !== 'usable'
}

/**
 * 凭据入口那个按钮写什么。
 *
 * 一格就是一把（标题带「API Key」），几格就是几段（写「凭据」）。格子数还
 * 说不准的时候（种类登记表没到手）一律写「凭据」：此时是几格都不知道。
 */
function accessLabel(access: ProviderKeyAccess, t: TFunction): string {
  return access.status === 'ready' && access.layout.fields.length === 1
    ? t('upstreams.keyLabel')
    : t('upstreams.credentialsLabel')
}

/**
 * 鼠标停在入口上时说的话：为什么现在点不了。
 */
function accessHint(
  access: ProviderKeyAccess,
  t: TFunction
): string | undefined {
  if (access.status === 'loading') {
    return t('upstreams.keysLoadingHint')
  }
  if (access.status === 'failed') {
    return access.message
  }
  return undefined
}

/**
 * 一个平台名下的账号与凭据。
 *
 * 账号是 provider 表里的一行：同一个平台下可以有好几个（MiniMax Code 的主账号
 * 与 M plan、中转站的每个租户各一行）。列表由平台那一行带下来，这里不再单取一
 * 次账号列表。
 */
export function ProviderAccounts({
  access,
  platform,
  platformState,
  accounts,
  loggingIn,
  busyAccountId,
  refreshing,
  onLogin,
  onDelete,
  onManageKeys,
  onToggleEnabled,
  onRename,
  onWeightChange,
  canLogin,
}: {
  /** 这一类平台的凭据入口：能不能填、不能填的时候为什么（判据在 provider-key-fields 那一层）。 */
  access: ProviderKeyAccess
  /** 平台 id：排序区的 aria 标签里带它。 */
  platform: string
  /** 平台状态：推理测试弹窗拉模型目录时带上它。 */
  platformState: UpstreamState
  /** 这个平台名下的账号，按创建先后排（也就是权重次序）。 */
  accounts: Account[]
  /** 正在发起登录。 */
  loggingIn: boolean
  /** 正在改开关的那个账号。 */
  busyAccountId: string | null
  /** 列表在重取：重取完之前别动开关，免得先弹回旧值再跳到新值。 */
  refreshing: boolean
  /** 点「登录」：开一次登录会话。已有的旧会话由登录覆盖。 */
  onLogin: (account: Account) => void
  /** 点「注销」：删掉这个账号这一行，连同它名下的凭据。 */
  onDelete: (account: Account) => void
  /** 管理这个账号的 API Key。 */
  onManageKeys: (account: Account) => void
  /** 拨开关：开或关这个账号。 */
  onToggleEnabled: (account: Account, enabled: boolean) => void
  /** 改别名。 */
  onRename: (account: Account, alias: string) => void
  /** 改权重：大的先试。 */
  onWeightChange: (account: Account, weight: number) => void
  /**
   * 这个平台的插件带不带 LOGIN 能力（capabilities）。
   * 无 LOGIN 的插件账号页不给登录按钮；有 LOGIN 时按账户登录态显隐
   * （status=usable 视为已登录，隐藏；其余未登录显示）。
   */
  canLogin?: boolean
}) {
  const { t } = useTranslation()
  const [picked, setPicked] = useState('')
  /** 排序模式：只在账号够多时开，退出后行回到表格。 */
  const [sorting, setSorting] = useState(false)
  /** 正要测的那条推理凭据：null 表示弹窗关着。 */
  const [testingCredential, setTestingCredential] = useState<Credential | null>(
    null
  )
  /** 排序草稿：账号 id 的次序；进入模式时照服务端次序。 */
  const [draftIds, setDraftIds] = useState<string[]>([])
  /** 上次存过的次序：退出模式时不再把同一批改动发一遍。 */
  const committedIds = useRef<string[]>([])
  // 选中的账号：用户点过的那个；没点过就用第一个 —— 省得先点一下才看到凭据。
  const activeId =
    picked && accounts.some((account) => account.id === picked)
      ? picked
      : (accounts[0]?.id ?? '')
  const active = accounts.find((account) => account.id === activeId)

  const allCredentials = useAllCredentials()
  const credentials = allCredentials.data
  const activeCredentials = (credentials?.credentials ?? []).filter(
    (credential) => credential.accountId === activeId
  )

  // 推理测试按钮挂在账号行上：只有账号状态可用、且有一条可用的推理凭据
  // 才给。状态本身来自后端（开放平台看推理 Key，插件平台看登录会话）。
  const inferenceCredentialFor = (account: Account): Credential | undefined => {
    if (account.status !== 'usable') return undefined
    return (credentials?.credentials ?? []).find(
      (credential) =>
        credential.accountId === account.id &&
        credential.inference &&
        credential.status === 'usable'
    )
  }
  // 给不给「填 key」的入口：这一类平台的凭据有已知的格子（access.status 为
  // ready）。会话型的平台（MiniMax、Qoder、WorkBuddy、ZCode）没有格子，也不给
  // 入口 —— 它们的凭据是登录会话，贴 key 服务端会拒。
  // 格子数还说不准的时候（登记表没到手）入口给出来但是禁用的：开着它去保存，
  // 短掉的那几段会被服务端当成空串清掉。
  const canSetKeys = access.status !== 'none'
  // 登录按钮按账户登录态：插件无 LOGIN 能力时整列不给；有 LOGIN 时
  // status=usable（已登录有可用会话）隐藏，其余（missing/expired/error）显示。
  // 与 api_key 有无解耦：api_key 只决定请求通不通，不决定登录按钮。
  const hasUsableLoginSession = (accountId: string): boolean =>
    (credentials?.credentials ?? []).some(
      (credential) =>
        credential.accountId === accountId &&
        credential.kind === 'session' &&
        credential.status === 'usable'
    )
  const showLoginFor = (account: Account): boolean => {
    if (canLogin !== true) return false
    // 凭据列表到手后按该账号自己的会话判「已登录」：与 api_key 有无解耦，
    // 插件登录写成 session 后登录按钮就消失。列表未到时退回账号状态。
    if (credentials) return !hasUsableLoginSession(account.id)
    return account.status !== 'usable'
  }


  if (accounts.length === 0) {
    return (
      <div>
        <EmptyState title={t('upstreams.noAccounts')} />
      </div>
    )
  }

  /**
   * 落到第 index 位该拿多少权重：与主路由弹窗同一条规则，最上面的最大。
   * 后端按权重从大到小排，保存后重新拉取次序会自己对上。
   */
  const commitOrder = (ids: string[]) => {
    const before = committedIds.current
    if (
      ids.length === before.length &&
      ids.every((id, index) => before[index] === id)
    ) {
      return
    }
    ids.forEach((id, index) => {
      if (before[index] === id) return
      const row = accounts.find((account) => account.id === id)
      // 别名是普通 string：不带上就会被清掉，这里借已有的保存入口处理。
      if (row) onWeightChange(row, targetWeight(index, ids.length))
    })
    committedIds.current = ids
  }
  const reorder = (from: number, to: number) => {
    if (
      from === to ||
      to < 0 ||
      from >= draftIds.length ||
      to >= draftIds.length
    ) {
      return
    }
    const next = [...draftIds]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    setDraftIds(next)
    commitOrder(next)
  }
  const toggleSorting = () => {
    if (sorting) {
      // 落位时已经存过：这里再走一遍只兜住还没提交的变化。
      commitOrder(draftIds)
      setSorting(false)
      return
    }
    const ids = accounts.map((account) => account.id)
    setDraftIds(ids)
    committedIds.current = ids
    setSorting(true)
  }
  const ordered = draftIds
    .map((id) => accounts.find((account) => account.id === id))
    .filter((row): row is Account => row !== undefined)

  // 外层已经留了边距，这里只管自己内部的排布。
  return (
    <div className='grid gap-4'>
      {accounts.length >= 2 ? (
        <div className='flex justify-end'>
          <Button
            variant='outline'
            size='sm'
            aria-pressed={sorting}
            aria-label={t('upstreams.sortAccountsAria', { id: platform })}
            onClick={toggleSorting}
          >
            {sorting ? t('upstreams.finishSorting') : t('upstreams.sort')}
          </Button>
        </div>
      ) : null}
      {sorting ? (
        <DragSortList
          items={ordered}
          getId={(account) => account.id}
          ariaLabel={t('upstreams.accountsSortAria', { id: platform })}
          hint={t('upstreams.accountsSortHint')}
          rowProps={(account) => ({ 'data-account-id': account.id })}
          renderItem={(account) => (
            <>
              <span className='text-sm font-medium'>
                {accountDisplayName(account, t)}
              </span>
            </>
          )}
          rowActions={(account, index, total) => (
            <>
              <Button
                size='sm'
                variant='outline'
                aria-label={t('upstreams.moveUpAria', {
                  id: accountDisplayName(account, t),
                })}
                disabled={index === 0}
                onClick={() => reorder(index, index - 1)}
              >
                {t('upstreams.moveUp')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                aria-label={t('upstreams.moveDownAria', {
                  id: accountDisplayName(account, t),
                })}
                disabled={index === total - 1}
                onClick={() => reorder(index, index + 1)}
              >
                {t('upstreams.moveDown')}
              </Button>
            </>
          )}
          onMove={reorder}
        />
      ) : (
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t('upstreams.headerAccount')}</TableHead>
            <TableHead className='text-right'>
              {t('upstreams.headerWeight')}
            </TableHead>
            <TableHead>{t('upstreams.headerState')}</TableHead>
            <TableHead className='text-right'>
              {t('upstreams.credentialsLabel')}
            </TableHead>
            <TableHead className='text-right'>
              {t('upstreams.headerQuota')}
            </TableHead>
            <TableHead className='text-right'>
              {t('upstreams.headerEnabled')}
            </TableHead>
            <TableHead className='text-right'>
              {t('upstreams.headerActions')}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {accounts.map((account) => (
            <TableRow
              key={account.id}
              data-state={activeId === account.id ? 'selected' : undefined}
              className='cursor-pointer'
              onClick={() => setPicked(account.id)}
            >
              <TableCell>
                <div className='grid gap-0.5'>
                  {/* 账号名是一个真的按钮：光标点得到，键盘也走得到。 */}
                  <Button
                    variant='link'
                    className='h-auto w-fit justify-start p-0 font-medium'
                    aria-current={activeId === account.id ? 'true' : undefined}
                    onClick={(event) => {
                      event.stopPropagation()
                      setPicked(account.id)
                    }}
                  >
                    {accountDisplayName(account, t)}
                  </Button>
                </div>
              </TableCell>
              <TableCell className='text-right font-mono'>
                {account.weight}
              </TableCell>
              <TableCell>
<div className='grid gap-0.5'>
  <StatusBadge
    status={account.status}
    labels={accountStatusLabels(t)}
  />
</div>
              </TableCell>
              <TableCell className='text-right font-mono'>
                {account.credentialCount}
              </TableCell>
              <TableCell className='text-right'>
                {/* 额度分三种：套餐额度、积分、余额。单位不同，不相加，也不换算。 */}
                <QuotaSummary quota={account.quota} />
              </TableCell>
              <TableCell className='text-right'>
                {/* 开关在这一格自己处理点击：拨开关不该顺带把这一行选中。 */}
                <div
                  className='flex justify-end'
                  onClick={(event) => event.stopPropagation()}
                >
                  <Switch
                    checked={account.enabled}
                    disabled={busyAccountId === account.id || refreshing}
                    onCheckedChange={(checked) =>
                      onToggleEnabled(account, checked)
                    }
                    aria-label={t('upstreams.switchAria', {
                      name: accountDisplayName(account, t),
                    })}
                  />
                </div>
              </TableCell>
              <TableCell className='text-right'>
                <div
                  className='flex items-center justify-end gap-2'
                  onClick={(event) => event.stopPropagation()}
                >
                  {/* 别名是账号自己的：同一个平台下两个账号靠它分辨。这里只给
                      铅笔，名字在左边那一列已经显示了。 */}
                  <ProviderAliasCell
                    providerId={account.id}
                    alias={account.alias ?? ''}
                    iconOnly
                    onSave={(alias) => onRename(account, alias)}
                  />
                  {(() => {
                    const testCredential = inferenceCredentialFor(account)
                    if (!testCredential) return null
                    return (
                      <Button
                        variant='outline'
                        size='sm'
                        onClick={() => setTestingCredential(testCredential)}
                      >
                        <Stethoscope />
                        {t('upstreams.testInference')}
                      </Button>
                    )
                  })()}
                  {canSetKeys ? (
                    // 禁用的时候按钮自己收不到鼠标事件（pointer-events: none），
                    // 所以提示挂在外面那个 span 上：鼠标停上去能看出为什么点不了。
                    <span
                      className='inline-flex flex-col items-end gap-0.5'
                      title={accessHint(access, t)}
                    >
                      <Button
                        variant='outline'
                        size='sm'
                        disabled={access.status !== 'ready'}
                        onClick={() => onManageKeys(account)}
                      >
                        <KeyRound />
                        {accessLabel(access, t)}
                      </Button>
                      {access.status === 'loading' ? (
                        <span className='text-xs text-muted-foreground'>
                          {t('upstreams.keysStillLoading')}
                        </span>
                      ) : null}
                      {access.status === 'failed' ? (
                        <span className='max-w-64 text-xs text-destructive'>
                          {access.message}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                  {/* 活动额度的领取不在平台行上：它是插件的动作，收在插件页的
                      ZCode 专属面板里（quota-plugins/zcode-claim）。 */}
                  {/* 登录按钮按账户登录态：需要凭证且未登录才显（见 showLoginFor）。 */}
                  {showLoginFor(account) ? (
                    <Button
                      size='sm'
                      disabled={loggingIn}
                      onClick={() => onLogin(account)}
                    >
                      <LogIn />
                      {t('upstreams.login')}
                    </Button>
                  ) : null}
                  {/* 注销 = 删掉这个账号这一行（凭据一起删），要先确认。 */}
                  <Button
                    variant='ghost'
                    size='icon-sm'
                    className='text-destructive hover:text-destructive'
                    aria-label={t('upstreams.deleteAccountAria', {
                      name: accountDisplayName(account, t),
                    })}
                    onClick={() => onDelete(account)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      )}


      {allCredentials.isPending ? (
        <LoadingState />
      ) : allCredentials.isError ? (
        <ErrorState
          error={allCredentials.error}
          onRetry={() => allCredentials.refetch()}
        />
      ) : activeCredentials.length === 0 ? (
        <EmptyState title={t('upstreams.noCredentials')} />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('upstreams.credentialsLabel')}</TableHead>
              <TableHead>{t('upstreams.headerType')}</TableHead>
              <TableHead>{t('upstreams.headerMask')}</TableHead>
              <TableHead>{t('upstreams.headerFingerprint')}</TableHead>
              <TableHead>{t('upstreams.headerState')}</TableHead>
              <TableHead>{t('upstreams.headerExpiry')}</TableHead>
              <TableHead className='text-right'>
                {t('upstreams.headerActions')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activeCredentials.map((credential) => {
              // 这条凭据属于哪个账号：重新登录要走这个账号的登录流程。
              const owner =
                accounts.find((account) => account.id === credential.accountId) ??
                active
              const relogin = needsRelogin(credential)
              return (
                <TableRow key={credential.id}>
                  <TableCell>
                    <div className='grid gap-0.5'>
                      <span className='font-medium'>
                        {credential.label || credential.id}
                      </span>
                      <span className='font-mono text-xs text-muted-foreground'>
                        {credential.id}
                        {credential.generation > 0
                          ? t('upstreams.credentialGeneration', {
                              n: credential.generation,
                            })
                          : ''}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell>
                    {/* 类型用中文：协议值（api_key / session / cookie）是后端
                        的枚举，不给操作者看。认不出的值原样显示，好让后端没
                        收敛干净的那条露出来。 */}
                    <Badge variant='outline'>
                      {credentialKindLabel(credential.kind) || '—'}
                    </Badge>
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {credential.masked || '—'}
                  </TableCell>
                  <TableCell className='font-mono text-xs'>
                    {credential.fingerprint || '—'}
                  </TableCell>
                  <TableCell>
                    <div className='grid gap-0.5'>
                      <StatusBadge status={credential.status} />
                      {credential.lastError ? (
                        <span className='text-xs text-destructive'>
                          {credential.lastError}
                        </span>
                      ) : null}
                      {/* 后端说了失效的原因就用它的话；没说的话补一句，免得
                          用户只看到一个「已过期」徽标。 */}
                      {relogin && !credential.lastError ? (
                        <span className='text-xs text-destructive'>
                          {t('upstreams.sessionUnusable')}
                        </span>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className='text-xs'>
                    {formatDateTime(credential.expiresAt)}
                    {credential.lastOkAt ? (
                      <div className='text-muted-foreground'>
                        {t('upstreams.lastOk', {
                          time: formatDateTime(credential.lastOkAt),
                        })}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell className='text-right'>
                    <div className='flex justify-end gap-2'>
                      {/* 会话失效了只能重新授权：走账号那一行现成的登录流程，
                          不另写一套。 */}
                      {relogin && owner ? (
                        <Button
                          size='sm'
                          disabled={loggingIn}
                          onClick={() => onLogin(owner)}
                        >
                          <LogIn />
                          {t('upstreams.relogin')}
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      {testingCredential ? (
        <InferenceTestDialog
          open
          onOpenChange={(open) => {
            if (!open) setTestingCredential(null)
          }}
          credential={testingCredential}
          platform={platform}
          platformState={platformState}
        />
      ) : null}
    </div>

  )
}
