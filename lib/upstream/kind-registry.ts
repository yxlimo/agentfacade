// lib/upstream/kind-registry.ts — 种类登记表：名字 → 这一家的能力。
//
// 为什么在 upstream：主语是**上游种类的契约**。这一张表与 registerKind、ProviderKind
// 是同一件事的两半 —— 表是「有哪几种」，registerKind 是「怎么进来」，契约是「进来
// 的是什么」。搬到 core 的理由曾经是「平台层与适配器层都要读」，那只说了读的人多，
// 没说这张表属于谁；而 core 里既没有种类、也没有登记，只有别人写进来的行。
//
// 顺带一说：搬到 core 换来的「少一条 platform → upstream 的值边」并不在分层之外 ——
// lib/platform 本来就把 upstream 列在自己的引用清单里，读一张种类表正是它该往下看的。
//
// 谁在读我（跨目录的值引）：
//   · lib/platform/{credentials,providers}.ts、lib/platform/platform-state/{state,judgment}.ts
//     —— 按平台行的 kind 取能力，是「这个平台能干什么」这个问题的读侧
//   · lib/upstream/provider-kinds.ts —— 登记时写表，并把这些查询再转出去给
//     lib/router、lib/admin、lib/kinds、lib/runtime 与 test/**
//
// 登记（registerKind）不在这里：登记还要再包一层目录覆盖（lib/catalog/model-overrides.ts），
// 那一条引用会从 lib/store 牵回来，所以登记留在契约旁边（lib/upstream/provider-kinds.ts）。
// 这里只给它开两个口子 —— 表本身与 ensureKinds：登记的入口仍然只有一个。

import type {
  CredentialField,
  CredentialPlan,
  ProviderKind,
  ProviderLoginMethod,
} from "./provider-kinds.ts";
import type { ProviderPolicy } from "../platform/providers.ts";
/**
 * The table itself. Exported because the only writer is registerKind
 * (lib/upstream/provider-kinds.ts), which is the one place that wraps a kind's
 * models() with the catalog override — keeping that wrap out of here keeps
 * this module free of lib/catalog and lib/store.
 */
export const REGISTRY = new Map<string, ProviderKind>();

// 登记推迟到第一次查询，不在模块求值期做：图里有环，求值期登记就会有人去读
// 邻居还没初始化的常量（踩过：组合根读某家的 kind 时那家正在求值）。
const initializers: (() => void)[] = [];
let initialized = false;

/** 排一件「第一次查询之前要做的事」；已经查过就直接做。 */
export function addKindInitializer(fn: () => void): void {
  if (initialized) {
    fn();
    return;
  }
  initializers.push(fn);
}

/** 第一次查询之前把初始化的那几件事做完；registerKind 也经它先完成初始化。 */
export function ensureKinds(): void {
  if (initialized) return;
  // 先置位：初始化里再调 registerKind 不该重来一遍
  initialized = true;
  for (const fn of initializers) fn();
}

/** 一个种类。 */
export function kindOf(kind: string): ProviderKind | null {
  ensureKinds();
  return REGISTRY.get(kind) ?? null;
}

/**
 * 这一类上游支持的策略。
 *
 * 没登记的种类只给「单一」：别的策略要有多个账号才有用，而多账号是各家
 * 自己的形态（开放平台一把 key 一个租户，中转站一个账号一个钱包）。
 *
 * 兜底只在这里一份：注册表里漏填 policies 的种类从这里过一遍，别处不再
 * 自己写一遍默认策略。
 */
export function policiesOfKind(kind: string): ProviderPolicy[] {
  return kindOf(kind)?.policies ?? ["single"];
}

/**
 * 全部种类，无序。
 *
 * 这个答案有两个读者，对顺序的要求相反：登录链的自检只问「有没有漏」，一条都不
 * 在乎；面板按 PLATFORM_ORDER 摆（那是 admin 的事，见 lib/admin/service/platform-kinds.ts）。
 * 在这里排一次，就把面板的顺序变成了共用层的事实，还要为它去引 upstream 的模块登记表。
 */
export function allKinds(): ProviderKind[] {
  ensureKinds();
  return [...REGISTRY.values()];
}

/**
 * 这一类上游的凭据声明。
 *
 * 没登记的种类给一份空的：一条凭据也列不出来，一把 key 也写不进去。那是「不
 * 知道」，不是「没有凭据」—— 种类没登记，猜不得。
 */
export function credentialsOfKind(kind: string): CredentialPlan {
  return kindOf(kind)?.credentials ?? EMPTY_CREDENTIALS;
}

/** 没登记凭据形状的那些种类走这一份：什么都不列、什么都不写。 */
const EMPTY_CREDENTIALS: CredentialPlan = {
  title: "",
  slots: () => [],
  fields: () => [],
  write: () => 0,
};

/**
 * 面板上能选的类型。
 *
 * The panel asks; it does not keep a list of its own.
 */
export function selectableKinds(): {
  kind: string;
  label: string;
  login: ProviderLoginMethod;
  needsRegion: boolean;
  regions: string[];
  policies: ProviderPolicy[];
  credentialTitle: string;
  credentialFields: CredentialField[];
}[] {
  return allKinds().map((k) => ({
    kind: k.kind,
    label: k.label,
    login: k.login,
    needsRegion: k.needsRegion ?? false,
    regions: k.regions ?? [],
    policies: policiesOfKind(k.kind),
    credentialTitle: k.credentials.title,
    // 平台的额度插件那几段不在这一份里：它们挂在平台那一行上（插件由平台指
    // 名），面板自己把它接在后面。这里只有这个种类自己定死的那几格。
    credentialFields: k.credentials.fields({ id: k.kind, platform: k.kind, kind: k.kind }),
  }));
}
