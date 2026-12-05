// lib/admin/models/published.ts — 公布的模型（聚合路由）。
//
// 公布的模型是面板管的：对外的 id 背后有几个上游模型、怎么分流量。
// 它们的元数据可以留空，留空就是「上游说多少就是多少」—— 两个上游 fronts
// 同一个模型时，面板给的是两者里较小的那个上下文。
import { allPlatforms } from "../../platform/platforms.ts";
import {
  deleteAggregateModel,
  getAggregateModel,
  listAggregateModels,
  listAggregateUsage,
  reloadAggregate,
  saveAggregateModel,
  type AggregateStrategy,
  type AggregateTarget,
} from "../../catalog/aggregate.ts";
import { catalogGroups, healthSnapshot, type UpstreamId } from "../upstreams.ts";
import { platformAvailabilities, type PlatformAvailability } from "../../platform/platform-state.ts";
import { aggregateCatalog, type AggregateEntry } from "../../router/catalog.ts";
import { TargetBlocker, UnpublishedReason } from "../../gen/agentfacade/admin/v1/admin_pb.ts";
// 失败的机器码与排查用的事实。文案在面板那一侧。
import type { AdminResult } from "../error-codes.ts";
import {
  currentTargetKey,
  mapUnpublishedBlocker,
  platformStateOf,
  targetBlocker,
  targetKey,
  unpublishedReason,
  type PlatformLayer,
} from "./blockers.ts";

/** 一个公布出来的模型。 */
export interface PublishedModelView {
  id: string;
  displayName: string;
  enabled: boolean;
  /**
   * 根路由现在真的公布它吗？
   *
   * 判据跟根路由一样：模型开着，而且至少有一个目标还在某个上游的目录里。
   * 上游全关着的时候，模型在库里但没人能接 —— 面板上要看得见这件事。
   */
  published: boolean;
  /** 没公布的原因。公布了就没有这个字段。 */
  unpublishedReason?: UnpublishedReason;
  strategy: string;
  /**
   * 元数据可以不给：不给就是「继承目标的值」。
   *
   * 这里是**库里存的那个**：空（NULL）就是继承，客户端原样存回去还是继承 ——
   * 上游改了才跟着改。现算出来的值在 `effective` 里，两个是不同的东西。
   */
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  effortOptions: string[];
  /**
   * 继承之后的值：现算的，算法跟根路由公布的是同一套（几个目标不一致时
   * 取最小的那个）。只读 —— 保存时忽略。
   */
  effective: {
    contextWindow?: number;
    maxOutputTokens?: number;
    reasoning?: boolean;
    toolCall?: boolean;
    effortOptions: string[];
  };
  targets: PublishedTargetView[];
  updatedAt: number;
}

/** 公布模型背后的一个上游模型。 */
export interface PublishedTargetView {
  groupName: string;
  upstreamModel: string;
  /** 权重。越大越优先。 */
  weight: number;
  enabled: boolean;
  requests: number;
  failed: number;
  /**
   * 现在真的会被用到的那一个目标（工作模型）。
   *
   * 同一时刻最多一个为 true。没有为 true 的目标时全部为 false —— 不指一个
   * 就是没有，别指一个假的。
   */
  current: boolean;
  /**
   * 这个目标现在接不了：平台在冷却、账号额度用尽、模型下架、凭据失效。
   *
   * 停用的目标不算「接不了」—— 它是自己关掉的，面板上写着「已停用」。
   */
  blocked: boolean;
  /** 为什么接不了：枚举给事实，文案在面板。没被挡就是 UNSPECIFIED。 */
  blocker: TargetBlocker;
  /** 机器词，只有冷却/额度这类才有：refused / rate-limit / quota。空串 = 没有。 */
  blockerReason: string;
  /** 什么时候能再接（unix 毫秒）。0 = 算不出来（不猜）。 */
  recoversAtMs: number;
}

/**
 * 公布的模型，面板看的形状。
 *
 * 元数据是**库里存的那个**，不是合出来的：存的是空（继承）就是没有，客户端
 * 原样存回去还是继承。合出来的值由目录那边算（lib/router/catalog.ts），
 * 面板要显示的话可以用 ListModels 与目标自己算。
 *
 * `contextWindow` 与 `maxOutputTokens` 报的是**继承之后的值** —— 面板上写
 * 「继承」对谁都没用，要看的是这个模型实际上能用多少。合出来的算法跟
 * aggregateCatalog 一样（几个目标不一致时取最小的），所以面板上看到的
 * 就是根路由公布的。
 *
 * `published` 与 `unpublishedReason` 是同一个判断的两面：公布了就没有理由，
 * 没公布就有理由。两边不能各算一套 —— 上游一关，模型立刻就不公布了。
 */
export function publishedModels(): PublishedModelView[] {
  const usage = listAggregateUsage();
  const groups = catalogGroups();
  // 继承之后的值：跟根路由公布的是同一套算法。
  const effective = new Map<string, AggregateEntry>();
  for (const entry of aggregateCatalog(groups, listAggregateModels())) {
    effective.set(entry.id, entry);
  }
  // 平台那一层算一次就够：同一个平台的几个目标问的是同一件事，账号与额度
  // 不该在循环里反复读。
  const snapshot = healthSnapshot().data;
  // 判定只算一遍：面板与路由用的是同一个答案（lib/platform/platform-state.ts）。
  const availabilities = platformAvailabilities(allPlatforms());
  const availabilityOf = (group: UpstreamId): PlatformAvailability | null =>
    availabilities.get(group) ?? null;
  const platformStates = new Map<string, PlatformLayer>();
  const stateOf = (group: UpstreamId): PlatformLayer => {
    let state = platformStates.get(group);
    if (!state) {
      const availability = availabilityOf(group);
      state = availability
        ? platformStateOf(availability, snapshot)
        : { usable: false, recoversAtMs: 0, blocker: TargetBlocker.UPSTREAM_DISABLED, blockerReason: "" };
      platformStates.set(group, state);
    }
    return state;
  };
  return listAggregateModels().map((model) => {
    // 一个判断，两处用：公布了就是没有理由，没公布就有理由。
    const reason = unpublishedReason(model, availabilityOf);
    const inherited = effective.get(model.id);
    // The target in force right now: null means nothing can serve this model.
    const current = currentTargetKey(model, availabilityOf);
    return {
      id: model.id,
      displayName: model.displayName,
      enabled: model.enabled,
      published: reason === UnpublishedReason.UNSPECIFIED,
      // A published model has no reason: the field is absent then.
      unpublishedReason: reason === UnpublishedReason.UNSPECIFIED ? undefined : reason,
      strategy: model.strategy,
      // What the database holds: absent means "inherit from the targets".
      // The computed value goes into `effective` instead — they are two
      // different things, and putting the computed one here would make the
      // panel save it back and turn "inherit" into a fixed number.
      contextWindow: model.contextWindow ?? undefined,
      maxOutputTokens: model.maxOutputTokens ?? undefined,
      reasoning: model.reasoning ?? undefined,
      toolCall: model.toolCall ?? undefined,
      effortOptions: model.effortOptions ?? [],
      // The value in force right now, computed the same way the root route
      // computes it.
      effective: {
        contextWindow: model.contextWindow ?? inherited?.contextWindow,
        maxOutputTokens: model.maxOutputTokens ?? inherited?.maxOutputTokens,
        reasoning: model.reasoning ?? inherited?.reasoning,
        toolCall: model.toolCall ?? inherited?.toolCall,
        effortOptions: model.effortOptions ?? inherited?.effortOptions ?? [],
      },
      updatedAt: model.updatedAt,
      targets: model.targets.map((target) => {
        const row = usage.find(
          (u) => u.modelId === model.id && u.group === target.group && u.upstreamModel === target.upstreamModel,
        );
        // 目标自己接不了（平台关了、没凭据）是目标的事；目标没问题但平台接不上
        // （冷却、额度用尽、排队）是平台的事 —— 两种都给出可渲染的事实。
        const base = targetBlocker(target, availabilityOf);
        const state = stateOf(target.group as UpstreamId);
        const blocked = target.enabled && (base !== UnpublishedReason.UNSPECIFIED || !state.usable);
        // 目标自己的理由优先；它没有理由时用平台那一层的细分。
        const mapped = blocked ? mapUnpublishedBlocker(base) : null;
        const blocker = !blocked ? TargetBlocker.UNSPECIFIED : mapped ?? state.blocker;
        const blockerReason =
          blocker === TargetBlocker.OUT_OF_CREDITS || blocker === TargetBlocker.COOLING ? state.blockerReason : "";
        return {
          groupName: target.group,
          upstreamModel: target.upstreamModel,
          weight: target.weight,
          enabled: target.enabled,
          requests: row?.requests ?? 0,
          failed: row?.failed ?? 0,
          current: current === targetKey(target),
          blocked,
          blocker,
          blockerReason,
          // 算不出来就是 0：前端不显示时间，不猜。
          recoversAtMs: state.recoversAtMs,
        };
      }),
    };
  });
}

/** 面板发过来的模型。 */
export interface PublishedModelInput {
  id: string;
  displayName: string;
  enabled: boolean;
  strategy: string;
  /** 不给 = 继承目标的值。 */
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  toolCall?: boolean;
  effortOptions: string[];
  targets: {
    groupName: string;
    upstreamModel: string;
    /** 权重。越大越优先。 */
    weight: number;
    enabled: boolean;
  }[];
}

/**
 * 保存一个公布的模型。
 *
 * 契约里「不给」就是继承目标的值，所以**不给就存 NULL**（继承），别存成 0
 * 或者 false —— 数据库那几列本来就是可空的，填死了就不再跟着上游变。
 * 客户端把读到的原样存回来，还是继承。
 *
 * 两个数字的 0 也当「没给」：0 不是真的上下文长度与输出上限，写进去会让
 * 模型目录拿它当承诺。布尔不一样：false 是真的「不支持」，要存进去。
 *
 * 目标的顺序是**权重从大到小**：先试权重大的，失败才试小的。权重一样时按
 * 上游模型名排 —— 面板要控制顺序，就给不同的权重。数据库里那列 position
 * 留着，但不再用它排序（写进去的是权重顺序里的序号）。
 *
 * 目标的请求数与失败数是网关自己数的，保存时会被覆盖，客户端传什么都不算。
 */
export function savePublishedModel(input: PublishedModelInput): AdminResult & { id: string } {
  const id = String(input.id ?? "").trim();
  if (!id) {
    // 契约里说「id 为空表示新建」，可新建的模型总得有个对外的 id：网关不替
    // 面板起名字，起了面板也不知道。
    return { ok: false, id: "", code: "MODEL_ID_MISSING", message: "model id is empty" };
  }
  if (!input.targets?.length) {
    return { ok: false, id, code: "MODEL_HAS_NO_TARGET", message: `model ${id} has no target` };
  }
  // 面板给的策略只认这三个：别的（漏传、拼错）都按单一目标兜底。
  const strategy: AggregateStrategy =
    input.strategy === "fallback" || input.strategy === "balance" ? input.strategy : "single";
  // 权重从大到小。权重一样时排序是稳定的，面板给的先后留着。
  const sorted = [...input.targets].sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1));
  const targets: AggregateTarget[] = sorted.map((target, index) => ({
    group: target.groupName as AggregateTarget["group"],
    upstreamModel: String(target.upstreamModel ?? "").trim(),
    weight: target.weight ?? 1,
    position: index,
    enabled: target.enabled !== false,
  }));
  if (targets.some((t) => !t.upstreamModel)) {
    const empty = targets.findIndex((t) => !t.upstreamModel);
    return {
      ok: false,
      id,
      code: "MODEL_MISSING_UPSTREAM",
      message: `model ${id} target ${empty + 1} (${targets[empty].group}) has no upstream model`,
    };
  }
  // 同一个（平台，上游模型）出现两次：数据库的主键就是这一对，重复的那一行
  // 插不进去，SQLite 抛约束错误，冒到面板那里是 500 加一句 internal error ——
  // 面板看不出是自己这份数据有重复。这里挡住，给一句说清哪一对重了的话。
  //
  // 权重不算：同一对给两个权重仍然是同一对，插进去照样撞主键。
  const occurrences = new Map<string, number>();
  for (const target of targets) {
    const key = targetKey(target);
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  for (const target of targets) {
    const count = occurrences.get(targetKey(target)) ?? 0;
    if (count < 2) continue;
    return {
      ok: false,
      id,
      code: "MODEL_DUPLICATE_TARGET",
      message: `duplicate target ${target.group}/${target.upstreamModel} (appears ${count} times)`,
    };
  }
  // 目录里没有这个名字，不拦。
  //
  // 上游的 /v3/config 不是「它实际能服务什么」的完整清单：实测 workbuddy.cn
  // 的 deepseek-v4.1-flash 和 kimi-k3.1-pro 后端都正常出话，那份目录里一个字
  // 都没提。拿一份不全的目录当边界，拦掉的是能用的模型 —— 这比放过一个拼错
  // 的名字更糟，而且被拦的人还看不出是目录的锅。
  //
  // 所以只记下来，写进回执：拼错了要有人提醒，但决定权在填的人手上。真的没
  // 这个模型的话，第一次请求上游会回 11102，那才是准的。
  const groups = catalogGroups();
  const unlisted: string[] = [];
  for (const target of targets) {
    const group = groups.find((g) => g.group === target.group);
    if (!group || group.models.length === 0) continue;
    const wanted = target.upstreamModel.toLowerCase();
    if (!group.models.some((m) => m.id.toLowerCase() === wanted)) {
      unlisted.push(`${target.group}/${target.upstreamModel}`);
    }
  }
  const model = saveAggregateModel({
    id,
    displayName: String(input.displayName ?? id),
    enabled: input.enabled !== false,
    strategy,
    // 0 不是真的上下文长度（模型目录会拿它当承诺），当「没给」处理。
    contextWindow: input.contextWindow ? input.contextWindow : null,
    maxOutputTokens: input.maxOutputTokens ? input.maxOutputTokens : null,
    reasoning: input.reasoning ?? null,
    toolCall: input.toolCall ?? null,
    effortOptions: input.effortOptions?.length ? input.effortOptions : null,
    targets,
  });
  // The published models are read once and then kept, so the panel's change has
  // to be picked up: the model is live right away, no restart needed.
  reloadAggregate();
  // 目录里没有的，回执里说一句 —— 存是存了，但可能是拼错了，也可能是目录漏了。
  const note = unlisted.length
    ? `; not in the catalog: ${unlisted.join(", ")} (saved as given)`
    : "";
  return { ok: true, id: model.id, message: `saved ${model.id} (${model.targets.length} targets)${note}` };
}

/** 删掉一个公布的模型。 */
export function deletePublishedModel(id: string): { ok: boolean; message: string } {
  if (!getAggregateModel(id)) return { ok: false, message: `没有这个模型：${id}` };
  deleteAggregateModel(id);
  reloadAggregate();
  return { ok: true, message: `已删除 ${id}` };
}
