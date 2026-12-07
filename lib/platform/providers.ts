// lib/providers.ts — 账号：一行一个登录身份。
//
// 平台是代码里的模板与表里的开放平台（lib/platforms.ts）：请求路径里那一段
// 就是它的 id。账号是这张表里的行：同一个平台下可以有多行 —— MiniMax Code 的
// 主账号与 M plan 是两行，中转站的每个租户也是一行。
//
// 一行有三个来处：
//
//   id        账号自己的键，自动生成（`1`、`2`……）。面板不显示它。
//   platform  它属于哪个平台。平台决定 kind、region 与说话的方式。
//   alias     面板上用来分辨两个账号。
//
// 账号 id 与平台 id 相互独立：关联只靠 provider.platform。id 不派生自平台
// —— 派生出来的 id 在平台改名或换绑时会跟着错位，还会让后缀看起来像某种
// 编号（它曾经被当成旧租户号读过）。面板显示 alias，id 只是键。
//
// kind 与 region 是从平台模板**派生**的，不是存的：它们是服务的属性，不是
// 哪个登录的身份。

import { store } from "../store/index.ts";
// 名字 → 能力的那张表在 lib/upstream/kind-registry.ts（上游种类的契约）。
import { kindOf } from "../upstream/kind-registry.ts";
import type { ProviderKind } from "../upstream/provider-kinds.ts";
import { allPlatforms, platformOfAny, platformPolicy } from "./platforms.ts";
// 失败的机器码与排查用的事实。文案在面板那一侧，这一层只说哪个平台不存在。
// 信封住在 lib/core（平台写入件不许认识管理接口那一层）；本文件只会有下面这一个码。
import type { Result } from "../core/result.ts";

/** 一个账号。 */
export interface ProviderRow {
  /** 账号 id。路径里不用它，路径里是平台 id。 */
  id: string;
  /** 它属于哪个平台：模板或者表里的开放平台，也是路径里那一段。 */
  platform: string;
  /** 派生自平台：怎么跟它说话。 */
  kind: string;
  /** 派生自平台：区域。 */
  region: string;
  /** 用来分辨同一个平台的两个账号。 */
  alias: string;
  /** 开关。 */
  enabled: boolean;
  /**
   * 权重：大的先试。
   *
   * 降级时按它排：谁先、谁后。同权重按建出来的先后。
   */
  weight: number;
  /** 派生自平台：这个平台的生效策略。 */
  policy: ProviderPolicy;
  createdAt: number;
  updatedAt: number;
}

/**
 * The policy that decides which of an upstream's accounts takes a request.
 *
 * `single`      one account, always the first.
 * `fallback`    try them in order; an account that cannot serve the request
 *               hands it to the next one.
 * `expiry_first` one account: the one whose balance runs out first. Any
 *               platform may pick it — the order comes from the balances
 *               the quota plugin reported, not from any particular vendor.
 *
 * The column has no per-kind default: the code does not know which upstream
 * has several accounts and which one has a balance, so the operator sets it.
 */
export type ProviderPolicy = "single" | "fallback" | "expiry_first";

/** Every policy there is. */
export const PROVIDER_POLICIES: ProviderPolicy[] = ["single", "fallback", "expiry_first"];

/** Is this one of the policies? The setter refuses anything else. */
export function isProviderPolicy(value: unknown): value is ProviderPolicy {
  return typeof value === "string" && (PROVIDER_POLICIES as string[]).includes(value);
}

/**
 * 全部账号，按平台排；同一平台里权重大的在前，同权重按建出来的先后。
 */
export function listProviders(): ProviderRow[] {
  const rows = store()
    .prepare(
      "SELECT id, platform, alias, enabled, weight, created_at, updated_at " +
        "FROM provider ORDER BY platform, weight DESC, created_at, id",
    )
    // SAFETY: SELECT 的列与 ProviderDbRow 逐列对上；node:sqlite 的 all() 返回
    // Record<string, SQLOutputValue>[]，编译器看不到列名，只能在这里说一次。
    // 值仍是 unknown，由 toRow 一格一格收窄。
    .all() as unknown as ProviderDbRow[];
  return rows.map(toRow);
}

/**
 * 某个平台下的账号，按权重排：大的先试。
 *
 * 这是降级时的次序 —— 「先调谁、谁接不了换谁」。
 */
export function accountsOfPlatform(platform: string): ProviderRow[] {
  return listProviders().filter((row) => row.platform === platform);
}

/** 某一个账号。 */
export function provider(id: string): ProviderRow | null {
  const row = store()
    .prepare("SELECT id, platform, alias, enabled, weight, created_at, updated_at FROM provider WHERE id = ?")
    .get(id) as ProviderDbRow | undefined;
  return row ? toRow(row) : null;
}
/**
 * provider 表的一行原样：列名就是库里那些，值类型不猜。
 *
 * 字段依据 lib/store/schema.ts 的 CREATE TABLE provider：
 * id / platform / alias / enabled / weight / created_at / updated_at。
 */
interface ProviderDbRow {
  id: unknown;
  platform: unknown;
  alias: unknown;
  enabled: unknown;
  weight: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function toRow(row: ProviderDbRow): ProviderRow {
  const platform = String(row.platform ?? "");
  // 平台有两个数据源：代码里的模板与表里的开放平台。kind 与 region 从两处合起来
  // 的那一份派生 —— 开放平台不在模板里，所以它拿到的是那个占位的 kind 名，
  // 不是空串（空串会让人以为这个账号没有种类）。
  const known = platformOfAny(platform);
  return {
    id: String(row.id),
    platform,
    kind: known?.kind ?? "",
    region: known?.region ?? "",
    alias: String(row.alias ?? ""),
    enabled: Number(row.enabled) !== 0,
    weight: Number(row.weight ?? 100),
    policy: platformPolicy(platform),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

/**
 * 这个平台的生效策略：它名下的几个账号怎么选。
 *
 * 传平台 id 或账号 id 都行 —— 路由那边拿到的是平台 id，适配器手里有时是
 * 账号行。
 */
export function policyOf(idOrPlatform: string): ProviderPolicy {
  // 平台有两处数据源：模板与表里的开放平台。只认模板的话，开放平台上的策略
  // 读不出来（面板上永远是「单一」）。
  const platform = platformOfAny(idOrPlatform) ? idOrPlatform : provider(idOrPlatform)?.platform;
  return platform ? platformPolicy(platform) : "single";
}

/**
 * 改一个 provider 的别名、开关与生效策略。
 *
 * 策略没给就是不改：面板只改开关的时候不能把策略顺手抹掉。
 */
export function updateProvider(
  id: string,
  patch: { alias?: string; enabled?: boolean; weight?: number },
): { ok: boolean; message: string } {
  const row = provider(id);
  if (!row) return { ok: false, message: `没有这个账号：${id}` };
  const alias = patch.alias === undefined ? row.alias : String(patch.alias).trim();
  const enabled = patch.enabled === undefined ? row.enabled : patch.enabled;
  // 权重是整数，可以是负的（负的排最后）。太大的没有意义，收到 10000。
  const weight = patch.weight === undefined ? row.weight : Math.max(-10000, Math.min(10000, Math.round(patch.weight)));
  store()
    .prepare("UPDATE provider SET alias = ?, enabled = ?, weight = ?, updated_at = ? WHERE id = ?")
    .run(alias, enabled ? 1 : 0, weight, Date.now(), id);
  return { ok: true, message: "已保存" };
}

/**
 * 在一个平台下加一个账号。
 *
 * id 是自动起的独立序号（`1`、`2`……），跟平台无关。路径里用的是平台 id，
 * 所以账号 id 只要不重就行；面板不显示它，认人靠 alias。
 */
export function addAccount(input: {
  platform: string;
  alias?: string;
}): Result<"ACCOUNT_PLATFORM_NOT_FOUND"> & { id?: string } {
  const platform = String(input.platform ?? "").trim();
  // 平台有两个数据源：代码里的模板与表里的开放平台。可选的那些从两处合起来
  // 拿 —— 只认模板的话，用户自己加的平台在面板上就没法选。
  const platforms = allPlatforms();
  if (!platforms.some((p) => p.id === platform)) {
    return {
      ok: false,
      code: "ACCOUNT_PLATFORM_NOT_FOUND",
      message: `no platform ${platform || "(empty)"}, known: ${platforms.map((p) => p.id).join(", ")}`,
    };
  }
  const id = nextAccountId();
  const now = Date.now();
  const existing = accountsOfPlatform(platform).length;
  const alias = String(input.alias ?? "").trim() || `${platformOfAny(platform)?.label ?? platform}${existing ? ` ${existing + 1}` : ""}`;
  // 新账号排在现有的后面：权重比现在最小的那个再低一点。
  const lowest = accountsOfPlatform(platform).reduce((min, row) => Math.min(min, row.weight), 100);
  const weight = Math.max(1, lowest - 10);
  store()
    .prepare(
      "INSERT INTO provider (id, platform, alias, enabled, weight, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
    )
    .run(id, platform, alias, weight, now, now);
  return { ok: true, message: `已新增：${alias}`, id };
}

/**
 * 下一个没人用的账号 id：一个自增整数。
 *
 * 序号取现有数字 id 里最大的那个加一，不从 1 开始找空洞 —— 删掉的号不再发放，
 * 免得新账号捡到旧账号的残留（冷却、日志里都按 id 认人）。
 *
 * id 只是一把键：它跟平台无关，也不给面板看。面板认人用 alias。
 */
function nextAccountId(): string {
  // SAFETY: SELECT 只取 id 一列；node:sqlite 的 all() 返回
  // Record<string, SQLOutputValue>[]，编译器看不到列名，只能在这里说一次。
  const rows = store()
    .prepare("SELECT id FROM provider")
    .all() as unknown as { id?: unknown }[];
  let next = 1;
  const taken = new Set<string>();
  for (const row of rows) {
    const id = String(row.id);
    taken.add(id);
    if (!/^\d+$/.test(id)) continue;
    next = Math.max(next, Number(id) + 1);
  }
  while (taken.has(String(next))) next++;
  return String(next);
}

/** 删一个 provider。它名下的凭据也一起删 —— 留着就没人认领了。 */
/**
 * Forget the credentials of a provider.
 *
 * The ids follow the pattern `session:provider:<id>`,
 * `key:provider:<id>…` and `account:<id>…`. The boundary is the colon: a
 * provider named `minimax` owns `key:provider:minimax:plan`, but not
 * `session:provider:qiniu` nor `session:provider:minimax-code-m-plan`
 * — those belong to providers of their own.
 */
export function deleteProviderCredentials(id: string): number {
  const db = store();
  const prefixes = [`session:provider:${id}`, `key:provider:${id}`, `account:${id}`];
  let dropped = 0;
  for (const prefix of prefixes) {
    // The exact id, and the ones below it (`<prefix>:<suffix>`).
    const result = db
      .prepare("DELETE FROM secrets WHERE id = ? OR id LIKE ?")
      .run(prefix, `${prefix.replace(/[%_]/g, "")}:%`);
    dropped += Number(result.changes ?? 0);
  }
  return dropped;
}

/**
 * 删一个账号的行。
 *
 * 只删行：凭据不归这一层管（各家平台的凭据长什么样不一样，那边知道）。
 * 删账号要连凭据一起删的话，走 admin 层那个（lib/admin/accounts/manage.ts）。
 */
export function deleteProviderRow(id: string): { ok: boolean; message: string } {
  const row = provider(id);
  if (!row) return { ok: false, message: `没有这个账号：${id}` };
  store().prepare("DELETE FROM provider WHERE id = ?").run(id);
  return { ok: true, message: "已删除" };
}

/** 开关。 */
export function providerEnabled(id: string): boolean {
  return provider(id)?.enabled ?? false;
}

/** 改开关。 */
export function setProviderEnabled(id: string, enabled: boolean): { ok: boolean; message: string } {
  return updateProvider(id, { enabled });
}

// 凭据的 id 算法在叶子模块里（lib/core/credential-ids.ts）：zcode/auth.ts 要用它，
// 从这里引会把各平台都拖进来（那边有模块循环），单独 import 它就会崩。
// 这里继续转出去，调用方不用改。
export { providerSecretId } from "../core/credential-ids.ts";

/** 它的 kind 在注册表里的那一条。 */
export function providerKindOf(id: string): ProviderKind | null {
  const row = provider(id);
  return row ? kindOf(row.kind) : null;
}
