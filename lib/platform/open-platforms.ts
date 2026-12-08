// lib/open-platforms.ts — 开放平台：平台表里的行，一行一个平台。
//
// 平台的唯一数据源就是这张表（代码里的模板名单已清空，见
// lib/platform-templates.ts）：面板上创建的平台都写进来，模拟客户端那一族按
// lib/upstream/platform-catalog.ts 的预置创建，厂商那几家也由用户自己建。
//
// 这一层只管数据：账号、路由与面板的接线是后面的阶段。
//
// 它不引 lib/platforms.ts —— 那一层要引它（平台列表从这张表出），反过来引就
// 成环。

import { store } from "../store/index.ts";
// 能建的平台种类：建的时候要照着它校验，拒绝时要把可选的列出来。
import {
  isSimulatedClientKind,
  PLATFORM_KIND_OPTIONS,
  platformCategoryOfKind,
  platformKindOptionOf,
  simulatedClientPresetsOfKind,
} from "../upstream/platform-catalog.ts";
// 失败的机器码与排查用的事实。文案在面板那一侧，这里只说「哪一格不对」。
//
// 信封住在 lib/core（平台写入件不许认识管理接口那一层）；码到 Connect 状态码的
// 映射是 admin 自己的事。下面这张码表是本文件能报的那些：admin 那边的表是它的
// 超集，所以把结果递给 adminError 仍然对得上 —— 这里写岔一个就不编译。
import type { Failure, Result } from "../core/result.ts";

/** 平台本身被拒的那几个码。 */
type PlatformFailureCode =
  | "PLATFORM_ID_MISSING"
  | "PLATFORM_ID_INVALID"
  | "PLATFORM_ID_RESERVED"
  | "PLATFORM_ID_TAKEN_BY_ACCOUNT"
  | "PLATFORM_ID_NOT_PRESET"
  | "PLATFORM_ALREADY_EXISTS"
  | "PLATFORM_LABEL_MISSING"
  | "PLATFORM_BASE_URL_MISSING"
  | "PLATFORM_BASE_URL_INVALID"
  | "PLATFORM_KIND_UNKNOWN"
  | "PLATFORM_KIND_NOT_CREATABLE"
  | "PLATFORM_KIND_FIXED"
  | "PLATFORM_NOT_FOUND"
  | "PLATFORM_WRITE_FAILED";

/** 这个文件会报的全部码：上面那些，加上头模板校验带回的那几个。 */
type PlatformErrorCode = PlatformFailureCode | HeaderTemplateErrorCode;
// 计费的形状：与 contextWindow 一样是上游报的，只是它多一层结构（币种、单位、
// 分时段倍率），所以形状在 lib/catalog/catalog-billing.ts 一处定，这里只引用。
import type { ModelBilling } from "../catalog/catalog-billing.ts";
// 头模板：OpenPlatformRow 的一格。校验与序列化都归那一层，这里只收与存。
// 那一层住在 lib/system：响应路径（lib/system/header-injection.ts）也读它。
import {
  parseStoredHeaders,
  serializeHeaders,
  validateHeaderTemplates,
  type HeaderTemplate,
  type HeaderTemplateErrorCode,
} from "../system/header-templates.ts";

// JSON 解析结果的收窄口：解析出来的东西先是 unknown，字段一个一个认。
import { jsonObjectOf } from "../dialect/json-value.ts";
/**
 * 开放平台的 kind 名字。
 *
 * 表里那些平台（用户自己加的）都是这一类：转发、方言、鉴权对它们完全一样，
 * 差别只在地址、key 与目录（lib/kinds/openai.ts）。
 *
 * 它住在这一层而不是 lib/platforms.ts：那一层引这一层，反过来引就成环，而环
 * 上的模块不能在求值期读别人的常量（登记 kind 时正好要读它）。
 */
export const OPEN_PLATFORM_KIND_NAME = "openai";

/**
 * 模型目录：有哪些模型、上次什么时候拉的。
 *
 * 这一份目录只有一个来源：上游。平台属于哪一族决定目录归谁（见
 * lib/upstream/platform-catalog.ts 的 platformCategoryOfKind）：方言族从上游拉，
 * 模拟客户端那一族用代码里的目录（那一族的行上没有目录）。
 */
export interface OpenPlatformModels {
  /** 模型名。 */
  items: string[];
  /**
   * 模型的参数，按模型 id 存。
   *
   * 与 items 一起写、一起读：items 是「这个平台有哪些模型」的唯一来源，参数只是
   * 那些模型各自的能力。老行（JSON 里没有这一格）读成空对象 —— 空的意思是我们
   * 不知道，不是「什么都不能」。
   */
  traits: Record<string, ModelTraits>;
  /** 上次拉目录的时刻（毫秒）。0 = 没拉过。 */
  fetchedAt: number;
}

/**
 * 一个模型的参数：上游报的（或者人写在行里的），不是我们猜的。
 *
 * 每一格都可能没有。没有与「0」「false」是两件事：false 会被客户端读成「不支持
 * 这个模型调工具」，0 会被读成「免费」。所以这里全是可选字段，写进来的值一定来自
 * 上游的明确答复，取不到就不写这一格（见 lib/upstream/open-platform-catalog.ts 那张路径表）。
 */
export interface ModelTraits {
  /** 上下文窗口（token）。 */
  contextWindow?: number;
  /** 输出上限（token）。上游没报就没有，客户端问多少就发多少。 */
  maxOutputTokens?: number;
  /** 能不能思考。 */
  reasoning?: boolean;
  /** 能选的思考档位。空数组是上游明确说「没有档位」，不是不知道。 */
  efforts?: string[];
  /**
   * 上游报的输入模态（"text"、"image/jpeg"……）。
   *
   * 只有上游报了才有这一格：模态是它自己的说法，我们不替它补。没报的那一侧
   * 就没有（空数组会被读成「不支持这一种」）。
   */
  modalitiesInput?: string[];
  /** 上游报的输出模态。同上，没报就没有。 */
  modalitiesOutput?: string[];
  /** 默认档位。列表那一层还没有这一格（CatalogModel），先存在行里。 */
  defaultEffort?: string;
  /** 能不能调工具。 */
  toolCall?: boolean;
  /** 按什么倍率计费：0 是免费。单位不明的那一份不取（见路径表）。 */
  credits?: number;
  /**
   * 这个模型的计费，上游在 /models 里报的那一份。
   *
   * 跟 contextWindow 一个性质：从上游解析出来的派生数据，刷新时重新求。落库只是
   * 让面板不必为了显示价格再打一次上游 —— 上游的原始条目解析完就丢了，不留这一格
   * 的话价格只在拉目录那一个进程里有。
   *
   * 没有这一格 = 上游没报计费（lib/catalog/catalog-billing.ts 的 mode: "none"）；
   * 有这一格而 unknown 为真 = 报了但给的不是价格（全 0 又没说币种与单位），
   * 那是个结论，不该当空丢掉。
   */
  billing?: ModelBilling;
}

/** 表里的一行。 */
export interface OpenPlatformRow {
  /** 路径里那一段。 */
  id: string;
  /** 面板上给人看的名字。 */
  label: string;
  /** 基础地址。 */
  baseUrl: string;
  /** 模型目录。 */
  models: OpenPlatformModels;
  /** 怎么跟它说话（kind 注册表里的那一类）。 */
  kind: string;
  /** 区域（空串就是没有）。 */
  region: string;
  /**
   * 平台自己给的信息不足时，从共性表（lib/catalog/common-model-traits.ts）里补参数。
   *
   * 默认关：共性表是人工整理的近似，只有用户明确打开才用。它只补字段、不造
   * 模型 —— 命中与不命中都不影响 items 里有哪些模型。
   */
  traitsFromCommon: boolean;
  /**
   * 转发时要给上游注入的头模板（面板配的）。
   *
   * 只有开放平台的请求路径读它（lib/system/header-injection.ts）：
   * 模拟客户端的请求按客户端指纹重建，不读这一格。
   */
  headers: HeaderTemplate[];
  createdAt: number;
  updatedAt: number;
}

/**
 * 平台 id 的形状：小写字母、数字与连字符。
 *
 * 长度上限 31 个字符（第一个字符加上最多 30 个）：路径里那一段越短越好读，
 * 也给路由前缀留出余地。
 */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;

/**
 * 网关自己占着的 id。
 *
 * 平台的 id 是请求路径里那一段（`/<platform>/v1/messages`），占着网关自己的
 * 那几段就绕不过来了。对应这几条路由：
 *
 *   v1       /v1/messages、/v1/chat/completions、/v1/models（根路由）
 *   admin    面板这一片的路径（旧的 JSON 路由在 /admin/…，现在是 Connect 的
 *            /agentfacade.admin.v1.AdminService/…，但这一段留给面板）
 *   health   /health（公开的健康检查）
 *   healthz  惯例上的健康检查名（现在没有这个端点，先占着）
 *   metrics  惯例上的指标端点名（现在没有这个端点，先占着）
 */
const RESERVED_IDS = new Set(["v1", "admin", "health", "healthz", "metrics"]);

/** 表里的全部开放平台，按 id 排。 */
export function listOpenPlatforms(): OpenPlatformRow[] {
  const rows = store()
    .prepare(
      "SELECT id, label, base_url, models, traits_from_common, kind, region, headers, created_at, updated_at " +
        "FROM platform ORDER BY id",
    )
    // SAFETY: SELECT 的列与 PlatformDbRow 逐列对上；node:sqlite 的 all() 返回
    // Record<string, SQLOutputValue>[]，编译器看不到列名，只能在这里说一次。
    // 值仍是 unknown，由 toRow 一格一格收窄。
    .all() as unknown as PlatformDbRow[];
  return rows.map(toRow);
}

/** 某一个开放平台。没有就是 null。 */
/**
 * platform 表的一行原样：列名就是库里那些（models / headers 存的是 JSON 字符串，
 * 解析归 toRow）。给它一个类型，SELECT 的结果就不用再 any。
 */
interface PlatformDbRow {
  id: unknown;
  label: unknown;
  base_url: unknown;
  models: unknown;
  traits_from_common: unknown;
  kind: unknown;
  region: unknown;
  headers: unknown;
  created_at: unknown;
  updated_at: unknown;
}

/** 某一个开放平台。没有就是 null。 */
export function openPlatformOf(id: string): OpenPlatformRow | null {
  const row = store()
    .prepare(
      "SELECT id, label, base_url, models, traits_from_common, kind, region, headers, created_at, updated_at " +
        "FROM platform WHERE id = ?",
    )
    .get(id) as PlatformDbRow | undefined;
  return row ? toRow(row) : null;
}

/**
 * 加一个开放平台。
 *
 * id 必须是能放进路径里的那一段，而且不能跟网关自己的路径或者已有的账号撞 ——
 * 账号的 id 跟平台 id 共用一个命名空间，撞了面板分不清哪个是哪个。已经在表里的
 * id（包括已经建好的模拟客户端）当然也不能重。
 */
export function createOpenPlatform(input: {
  id: string;
  label: string;
  baseUrl: string;
  /** 哪一类适配器。空串 = openai（OpenAI 兼容的通用平台）。 */
  kind?: string;
  /** 转发时要注入的头模板。坏值整条拒绝（写库之前校验）。 */
  headers?: unknown;
}): Result<PlatformErrorCode> {
  const id = String(input.id ?? "").trim();
  const problem = checkId(id);
  if (problem) return problem;
  if (openPlatformOf(id)) {
    return { ok: false, code: "PLATFORM_ALREADY_EXISTS", message: `platform ${id} already exists` };
  }
  const label = String(input.label ?? "").trim();
  if (!label) return { ok: false, code: "PLATFORM_LABEL_MISSING", message: "label is empty" };
  // 空串 = 通用那一类：契约里 AddPlatformRequest.kind 就是这么约定的（老面板
  // 不带这一格，建出来还是原来那个东西）。
  const kind = String(input.kind ?? "").trim() || OPEN_PLATFORM_KIND_NAME;

  let baseUrl = String(input.baseUrl ?? "").trim();
  let region = "";

  if (isSimulatedClientKind(kind)) {
    // 预置的模拟客户端：它不是「往某个地址讲某种方言」，而是冒充一个封闭
    // 客户端 —— 地址、区域、id 都是那个客户端的身份（改了会话就接不上），
    // 所以按目录定死，请求里那几格不收。
    const presets = simulatedClientPresetsOfKind(kind);
    if (!presets.length) {
      // 走到这里只有一种原因：目录里有这一类、但每条都 hidden（面板上还不给
      // 建，目录条目留着给 id 与区域用）。说成「没有预置，得从预置里选一个」是
      // 自相矛盾，用户会以为列表没刷新。目录里根本没有这一类的进不来
      // （isSimulatedClientKind 就是「含 hidden 的条目在不在」），它们在下面
      // checkKind 里被拒，答复里列得出能建的那几种。
      return {
        ok: false,
        code: "PLATFORM_KIND_NOT_CREATABLE",
        message: `kind ${kind} is created by the internal preset only`,
      };
    }
    const preset = presets.find((candidate) => candidate.id === id);
    if (!preset) {
      // id 是请求路径里那一段，也是调用方 base_url 的那一段：让它随便填，
      // 建出来就是一个谁都不认识的平台。
      return {
        ok: false,
        code: "PLATFORM_ID_NOT_PRESET",
        message: `kind ${kind} wants one of ${presets.map((candidate) => candidate.id).join(", ")}, got ${id}`,
      };
    }
    baseUrl = "";
    region = preset.region;
  } else {
    const urlProblem = checkBaseUrl(baseUrl);
    if (urlProblem) return urlProblem;
    const kindProblem = checkKind(kind);
    if (kindProblem) return kindProblem;
  }

  // 头模板在写库前过校验：坏值整条拒绝，不让半份配置落进表里。
  const checked = validateHeaderTemplates(input.headers);
  if (!checked.ok) return checked;
  const now = Date.now();
  // 目录是空的：建平台不预填目录 —— 目录归上游（方言族）或归代码（模拟客户端），
  // 两种都不是建平台的人说了算。
  const models: OpenPlatformModels = { items: [], traits: {}, fetchedAt: 0 };
  // kind 显式写：列的默认值是 openai，靠默认值就变成「谁都没说，反正建出来是
  // openai」—— 这一格现在由调用方定，写进去的必须是校验过的那一个。
  try {
    store()
      .prepare(
        "INSERT INTO platform " +
          "(id, label, base_url, models, kind, region, headers, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        label,
        normalizeBaseUrl(baseUrl),
        modelsJson(models),
        kind,
        region,
        serializeHeaders(checked.templates),
        now,
        now,
      );
  } catch (e) {
    const detail = (e as Error)?.message ?? String(e);
    // 上面的存在性检查只在本进程看得到：两个进程同时建同一个 id 时，后一个撞在
    // INSERT 的唯一约束上 —— 那仍然是重名，有自己的码。其余照着原样拼进细节
    // （字库层的原话，排查时要看）。
    if (/UNIQUE/i.test(detail) && /platform/i.test(detail)) {
      return { ok: false, code: "PLATFORM_ALREADY_EXISTS", message: `platform ${id} already exists: ${detail}` };
    }
    return { ok: false, code: "PLATFORM_WRITE_FAILED", message: `insert platform ${id} failed: ${detail}` };
  }
  return { ok: true, message: `已新增：${label}` };
}

/**
 * 改一个开放平台。
 *
 * 没给的字段不动：面板上只改名字的时候不能把地址顺手抹掉。
 */
export function updateOpenPlatform(
  id: string,
  patch: {
    label?: string;
    baseUrl?: string;
    /**
     * 平台自己给的信息不足时从共性表里补参数。不给 = 别动这一格。
     *
     * 它不管哪一族平台：模板行与模拟客户端的行也有这一格（它们的目录同样是
     * 上游不报参数的那一种）。
     */
    traitsFromCommon?: boolean;
    /**
     * 想改类型。只收「跟现在一样」与空串，别的都拒。
     *
     * 线路上没有这一格（UpdatePlatformRequest 不含它，只有 AddPlatformRequest
     * 有）。写在这里是防内部调用方 —— 比如将来的迁移或脚本 —— 误以为能改。
     * 想换类型只能删了重建。
     */
    kind?: string;
    /**
     * 转发时要注入的头模板。不给 = 别动这一格；给了空列表才是清空。
     *
     * 校验在写库之前（validateHeaderTemplates），坏值整条拒绝。
     */
    headers?: unknown;
  },
): Result<PlatformErrorCode> {
  const row = openPlatformOf(id);
  if (!row) return { ok: false, code: "PLATFORM_NOT_FOUND", message: `no platform ${id}` };
  // 类型建完就定下：换类型不是改一个字段，它名下的凭据、地址、目录都得跟着
  // 重算（七牛云要两段凭据、书生·端砚要两段，通用平台只要一段）—— 那是另一件
  // 事，不在「改平台」里做。同一类与空串当没传。
  const askedKind = String(patch.kind ?? "").trim();
  if (askedKind && askedKind !== row.kind) {
    return {
      ok: false,
      code: "PLATFORM_KIND_FIXED",
      message: `platform ${id} is ${row.kind}, change to ${askedKind} needs a rebuild`,
    };
  }
  const label = patch.label === undefined ? row.label : String(patch.label).trim();
  if (!label) return { ok: false, code: "PLATFORM_LABEL_MISSING", message: "label is empty" };
  // 模拟客户端的地址由预置定死（它是那个客户端的身份，改了会话就接不上）：
  // 面板上改个名字会送来空 base_url，那不是「把地址清空」而是要改别的格 —— 拿
  // 它去过非空校验，连改名都改不动。所以这一类不管请求里那一格，照库里存着。
  const simulated = isSimulatedClientKind(row.kind);
  // 地址：模拟客户端由预置定死；没给就是别动这一格
  let baseUrl = row.baseUrl;
  if (!simulated && patch.baseUrl !== undefined) {
    baseUrl = String(patch.baseUrl).trim();
  }
  if (!simulated) {
    const urlProblem = checkBaseUrl(baseUrl);
    if (urlProblem) return urlProblem;
  }
  // 头模板：没给 = 别动，给了就先校验（坏值整条拒绝），没给的保持行上原样。
  const checked = patch.headers === undefined ? null : validateHeaderTemplates(patch.headers);
  if (checked && !checked.ok) return checked;
  const headers = checked ? checked.templates : row.headers;
  // 参数补齐开关：没给 = 别动这一格
  let traitsFromCommonFlag = row.traitsFromCommon ? 1 : 0;
  if (patch.traitsFromCommon !== undefined) {
    traitsFromCommonFlag = patch.traitsFromCommon ? 1 : 0;
  }
  store()
    .prepare(
      "UPDATE platform SET label = ?, base_url = ?, " +
        "traits_from_common = ?, headers = ?, updated_at = ? WHERE id = ?",
    )
    .run(
      label,
      normalizeBaseUrl(baseUrl),
      traitsFromCommonFlag,
      serializeHeaders(headers),
      Date.now(),
      id,
    );
  return { ok: true, message: "已保存" };
}

/**
 * 把上游刚拉到的目录写进平台那一行。
 *
 * 目录由行说了算（各 kind 的 models() 读它，见 lib/catalog/catalog-models.ts），而
 * 有些平台的目录只落在 cache 表 —— 两处不一起走，「上游答了、面板上还是空」
 * 就成了常态。
 *
 * 写不写的判据是平台的族（lib/upstream/platform-catalog.ts 的 platformCategoryOfKind）：
 * 方言族那一份归上游，写进行里；模拟客户端那一族由代码给出，不写进行里。
 *
 * 行不存在也不同步：没有行可写。
 *
 * 参数按 id 保留：这次没报参数的那几个模型，行里原来那份留着（见
 * mergeModelTraits）。
 *
 * `fetchedAt` 跟着写成现在：它是「上次拉取的时刻」，面板拿它显示「上次拉取」；
 * 不写就等于说「从来没拉过」，而目录明明是刚拉回来的。`updated_at` 只在目录内容
 * 变了的时候动 —— 面板上那个「最后修改」说的是目录改过，不是每次问上游都算改。
 */
export function syncPlatformModels(
  platform: string,
  items: readonly unknown[],
  traits?: Record<string, ModelTraits>,
): void {
  const row = openPlatformOf(platform);
  if (!row) return;
  // 模拟客户端那一族：目录由代码给出，不写进行里。
  if (platformCategoryOfKind(row.kind) !== "dialect") return;
  const next = normalizeModels(items);
  // 空的不写：把行清空会让人以为模型没了，而上游答一个空清单多半是没答好（与
  // lib/catalog/catalog-cache.ts 拒收空清单同一件事）。
  if (!next.length) return;
  // 参数跟着清单走：这次报了的用这次的，没报的按 id 留着行里原来那些。
  const keptTraits = mergeModelTraits(row.models.traits, next, traits ?? row.models.traits);
  const same =
    next.length === row.models.items.length &&
    next.every((id, i) => id === row.models.items[i]) &&
    sameTraits(keptTraits, row.models.traits);
  const now = Date.now();
  store()
    .prepare("UPDATE platform SET models = ?, updated_at = ? WHERE id = ?")
    .run(
      modelsJson({ ...row.models, items: next, traits: keptTraits, fetchedAt: now }),
      same ? row.updatedAt : now,
      platform,
    );
}

/** 两份参数表说的是不是同一件事（键序不算）。 */
function sameTraits(a: Record<string, ModelTraits>, b: Record<string, ModelTraits>): boolean {
  const canon = (traits: Record<string, ModelTraits>): string =>
    JSON.stringify(
      Object.keys(traits)
        .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
        .map((id) => [id, Object.entries(traits[id]).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))]),
    );
  return canon(a) === canon(b);
}

/**
 * 删一个开放平台。
 *
 * 只删平台那一行：名下的账号与它们的凭据不归这一层管，级联由调用方负责
 * （那是账号层的事 —— 它才知道哪些凭据属于哪个账号）。调用方删平台之前
 * 必须自己把名下的账号删干净，否则那些账号就没有平台可挂了。
 *
 * 存在性检查在事务里读：事务外先读一遍的话，读到行与进事务之间别的进程（NAS 上的
 * 管理脚本、另一个实例）可以把这个 id 删掉再重建 —— 本进程删掉的就是别人刚建好的
 * 那一行，而用户看到的平台其实没被删。BEGIN IMMEDIATE 之后的读与删在同一个连接、
 * 同一个写事务里，中间插不进别人。
 */
export function deleteOpenPlatform(id: string): Result<PlatformErrorCode> {
  const db = store();
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!openPlatformOf(id)) {
      db.exec("ROLLBACK");
      return { ok: false, code: "PLATFORM_NOT_FOUND", message: `no platform ${id}` };
    }
    const removed = db.prepare("DELETE FROM platform WHERE id = ?").run(id);
    if (Number(removed.changes) === 0) {
      db.exec("ROLLBACK");
      return { ok: false, code: "PLATFORM_NOT_FOUND", message: `no platform ${id} (nothing deleted)` };
    }
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 事务可能已经没了 */
    }
    throw new Error(
      `删除平台 ${id} 失败：${(e as Error)?.message ?? String(e)}。` +
        `事务已全部回滚，平台行保持删除前的状态。`,
    );
  }
  return { ok: true, message: "已删除" };
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

/** 这个 id 能不能用。不能的话给一个码。 */
function checkId(id: string): Failure<PlatformFailureCode> | null {
  if (!id) return { ok: false, code: "PLATFORM_ID_MISSING", message: "platform id is empty" };
  if (!ID_PATTERN.test(id)) {
    return { ok: false, code: "PLATFORM_ID_INVALID", message: `platform id ${id} is not [a-z0-9][a-z0-9-]{0,30}` };
  }
  if (RESERVED_IDS.has(id)) {
    return { ok: false, code: "PLATFORM_ID_RESERVED", message: `platform id ${id} is reserved by the gateway` };
  }
  if (isAccountId(id)) {
    return { ok: false, code: "PLATFORM_ID_TAKEN_BY_ACCOUNT", message: `platform id ${id} is an account id` };
  }
  return null;
}

/**
 * 这个 id 已经是一个账号了？
 *
 * 账号 id 与平台 id 共用一个命名空间：账号 id 是 `<平台>-<序号>`（`qoder-2`），
 * 跟平台 id 长得一样。面板按 id 查两边，撞了就分不清哪个是哪个 —— 所以
 * 账号先占了的名字，平台不能要。
 *
 * 查的是 provider 表，跟 lib/providers.ts 的 provider(id) 是同一张表。这里
 * 不引那一层：它引平台层，平台层引这里，再引回去就是一个环。
 */
function isAccountId(id: string): boolean {
  const row = store().prepare("SELECT id FROM provider WHERE id = ?").get(id);
  return row !== undefined;
}

/**
 * 这一类平台建不建得了。
 *
 * 收下去的 kind 一旦是注册表里没有的那一个，这个平台就彻底接不了请求（路由
 * 按 kind 分派，认不出就无路可走），而面板上看得见它 —— 所以拦在写库之前。
 * 能建的那几个列进细节，排查时一眼看得见能选什么。
 */
function checkKind(kind: string): Failure<PlatformFailureCode> | null {
  if (platformKindOptionOf(kind)) return null;
  const known = PLATFORM_KIND_OPTIONS.map((option) => option.kind);
  return {
    ok: false,
    code: "PLATFORM_KIND_UNKNOWN",
    message: `no platform kind ${kind}, creatable: ${known.join(", ")}`,
  };
}

/** 地址能不能用。 */
function checkBaseUrl(value: string): Failure<PlatformFailureCode> | null {
  if (!value) return { ok: false, code: "PLATFORM_BASE_URL_MISSING", message: "base url is empty" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, code: "PLATFORM_BASE_URL_INVALID", message: `base url ${value} is not a url` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, code: "PLATFORM_BASE_URL_INVALID", message: `base url ${value} is not http(s)` };
  }
  if (!url.hostname) {
    return { ok: false, code: "PLATFORM_BASE_URL_INVALID", message: `base url ${value} has no host` };
  }
  return null;
}

/**
 * 地址存进去之前去掉结尾的斜杠。
 *
 * 将来拼路径时不会拼出 `//v1` 那种东西（`https://x/v1` + `/v1/models`）。
 */
function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

/* ------------------------------------------------------------------ *
 * 模型目录
 * ------------------------------------------------------------------ */

/**
 * 目录存进库里的样子。
 *
 * 整个目录是一个 JSON：模型名、各模型参数、上次什么时候拉的。
 *
 * 参数跟着清单一起写：`traits: { "<modelId>": { contextWindow: 256000 } }`。
 * 只写取到过的那几格，取不到的字段不出现 —— 写成 0 或 false 是另一份意思。
 */
function modelsJson(models: OpenPlatformModels): string {
  return JSON.stringify({
    items: models.items,
    traits: models.traits,
    fetchedAt: models.fetchedAt,
  });
}

/**
 * 读目录。
 *
 * 坏掉的 JSON 读成空目录，不抛：一个写坏的行不该让整个平台列表读不出来。
 */
function parseModels(raw: unknown): OpenPlatformModels {
  const empty: OpenPlatformModels = { items: [], traits: {}, fetchedAt: 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    return empty;
  }
  if (Array.isArray(parsed)) {
    // 早期存的是单纯的模型名数组。
    return { items: normalizeModels(parsed), traits: {}, fetchedAt: 0 };
  }
  const obj = jsonObjectOf(parsed);
  if (!obj) return empty;
  const items = normalizeModels(Array.isArray(obj.items) ? obj.items : []);
  return {
    items,
    // 老行没有这一格：空对象 —— 我们不知道这些模型的参数，不是「什么都没」。
    traits: normalizeTraitsMap(obj.traits, items),
    fetchedAt: Number(obj.fetchedAt ?? 0) || 0,
  };
}

/** 模型名：去掉空的，去掉重号的。 */
function normalizeModels(items: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of items) {
    const name = String(raw ?? "").trim();
    if (!name || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

/**
 * 参数里认的数。
 *
 * 0 照收：那是上游明确说的（上下文 0 罕见，倍率 0 就是免费）。负数、非数、
 * null 都算没有 —— 不拿一个猜的数去顶一个没报的数。
 */
export function traitNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

/** 一个模型的参数：只留认得的键，类型不对的当没写。 */
/**
 * 计费：只收形状对的那一份。
 *
 * 与其它参数同一个口径：认不出的值当没给（不是 0）。两处不一样：
 *
 *   mode 只有 token / multiplier 两种：none 就是「没有这一格」，不存。
 *   unknown 是结论，照收 —— 上游报了但报的不是价格（全 0 又没说币种与单位）
 *    与「上游什么都没报」不是一回事，丢了就把一句话误成了空白。
 */
function normalizeBilling(raw: unknown): ModelBilling | undefined {
  const src = (raw ?? {}) as Record<string, unknown>;
  if (src.mode !== "token" && src.mode !== "multiplier") return undefined;
  const billing: ModelBilling = { mode: src.mode };
  if (src.currency === "CNY" || src.currency === "USD") billing.currency = src.currency;
  const input = traitNumber(src.inputPerMillion);
  if (input !== undefined) billing.inputPerMillion = input;
  const output = traitNumber(src.outputPerMillion);
  if (output !== undefined) billing.outputPerMillion = output;
  const cacheRead = traitNumber(src.cacheReadPerMillion);
  if (cacheRead !== undefined) billing.cacheReadPerMillion = cacheRead;
  const credits = traitNumber(src.credits);
  if (credits !== undefined) billing.credits = credits;
  if (Array.isArray(src.multipliers)) {
    const multipliers: { factor: number }[] = [];
    for (const row of src.multipliers) {
      const factor = traitNumber((row as { factor?: unknown } | null)?.factor);
      if (factor !== undefined) multipliers.push({ factor });
    }
    if (multipliers.length) billing.multipliers = multipliers;
  }
  if (src.unknown === true) billing.unknown = true;
  return billing;
}

/** 字符串列表：不是数组就是没给；数组里的空项与重号去掉。 */
function stringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    const value = String(item ?? "").trim();
    if (!value || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

function normalizeTraits(raw: unknown): ModelTraits {
  const src = (raw ?? {}) as Record<string, unknown>;
  const out: ModelTraits = {};
  const contextWindow = traitNumber(src.contextWindow);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxOutputTokens = traitNumber(src.maxOutputTokens);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  const credits = traitNumber(src.credits);
  if (credits !== undefined) out.credits = credits;
  if (typeof src.reasoning === "boolean") out.reasoning = src.reasoning;
  if (typeof src.toolCall === "boolean") out.toolCall = src.toolCall;
  if (typeof src.defaultEffort === "string" && src.defaultEffort.trim()) {
    out.defaultEffort = src.defaultEffort.trim();
  }
  if (Array.isArray(src.efforts)) {
    // 空数组照收：上游明确说「没有档位」，与「不知道有没有」不是同一件事。
    const efforts: string[] = [];
    for (const level of src.efforts) {
      const name = String(level ?? "").trim();
      if (!name || efforts.includes(name)) continue;
      efforts.push(name);
    }
    out.efforts = efforts;
  }
  const modalitiesInput = stringList(src.modalitiesInput);
  if (modalitiesInput) out.modalitiesInput = modalitiesInput;
  const modalitiesOutput = stringList(src.modalitiesOutput);
  if (modalitiesOutput) out.modalitiesOutput = modalitiesOutput;
  const billing = normalizeBilling(src.billing);
  if (billing) out.billing = billing;
  return out;
}

/**
 * 一行的参数表：只留清单里还在的模型。
 *
 * 不在清单里的那几条是死数据（那是清目录之前的模型），留着只会让人以为它们
 * 还在服务。
 */
function normalizeTraitsMap(raw: unknown, ids: readonly string[]): Record<string, ModelTraits> {
  const src = (raw ?? {}) as Record<string, unknown>;
  const out: Record<string, ModelTraits> = {};
  for (const id of ids) {
    const traits = normalizeTraits(src[id]);
    if (Object.keys(traits).length) out[id] = traits;
  }
  return out;
}

/**
 * 新目录的参数：这次说了的用这次的，没说的按 id 留着行里原来那份。
 *
 * 上游这次没报某个模型的参数，意思是「它没说话」，不是「参数变成了空」—— 把旧值
 * 一起擦掉等于一次抓取就把已知的事实丢掉。刷新目录（lib/upstream/open-platform-catalog.ts）
 * 与 cache 同步（syncPlatformModels）对这件事同一个口径。
 *
 * `reported` 只放上游真报了的：键不在、或者是个空对象，都当没说话。
 */
export function mergeModelTraits(
  previous: Record<string, ModelTraits>,
  ids: readonly string[],
  reported: Record<string, ModelTraits>,
): Record<string, ModelTraits> {
  const out: Record<string, ModelTraits> = {};
  for (const id of ids) {
    const said = reported[id];
    const traits = said && Object.keys(said).length ? said : previous[id];
    // 空对象就是一个参数也不知道：留一条空的只会让参数表看起来有内容。
    if (!traits || !Object.keys(traits).length) continue;
    out[id] = traits;
  }
  return out;
}

/** 一行变一个对象。 */
function toRow(row: PlatformDbRow): OpenPlatformRow {
  return {
    id: String(row.id),
    label: String(row.label ?? ""),
    baseUrl: String(row.base_url ?? ""),
    models: parseModels(row.models),
    kind: String(row.kind ?? "openai"),
    region: String(row.region ?? ""),
    traitsFromCommon: Number(row.traits_from_common ?? 0) !== 0,
    // 坏 JSON 读成空：一行写坏不该拖垮整个平台列表，更不该让转发挂掉。
    headers: parseStoredHeaders(row.headers),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}
