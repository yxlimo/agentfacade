// lib/core/kind-registry.ts — 种类登记表：名字 → 这一家的能力。
//
// 为什么在这一层：表是一张纯查表（查一次名字，拿回一个 ProviderKind）。平台层要按
// 平台行的 kind 取能力，适配器层要用同一张表，那它就不能住在任何一边的目录里：
// 放在 lib/upstream 会让平台层向上引，放在 lib/platform 会让适配器层向上引。
//
// 登记（registerKind）不在这里：登记还要再包一层目录覆盖（lib/catalog/model-overrides.ts），
// 那一条引用会从 lib/store 牵回来，所以登记留在契约旁边（lib/upstream/provider-kinds.ts）。
// 这里只给它开两个口子 —— 表本身与 ensureKinds：登记的入口仍然只有一个。

import { platformOrderIndex } from "../upstream/platform-module.ts";
import type {
  CredentialField,
  CredentialPlan,
  ProviderKind,
  ProviderLoginMethod,
} from "../upstream/provider-kinds.ts";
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
 * 全部种类，按 lib/upstream/platform-module.ts 那份显式顺序。
 *
 * 顺序不按登记先后：登记什么时候发生取决于谁先查，而面板的选手顺序不能
 * 取决于那个。
 */
export function allKinds(): ProviderKind[] {
  ensureKinds();
  return [...REGISTRY.values()].sort((a, b) => platformOrderIndex(a.kind) - platformOrderIndex(b.kind));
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
