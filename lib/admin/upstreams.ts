// lib/admin/upstreams.ts — 上游的共同视图。
//
// /health 与管理面板问的是同一批东西：哪个上游开着、它现在公布多少模型、
// 凭据是什么状态、账号上还剩多少。这个模块是唯一知道怎么去问的地方，
// 两边共用，免得各问各的、答得不一样。
//
// 开关在数据库的 provider.enabled 上，每次现读：面板改了，下一个请求就是新的
// —— 不用重启，也不用重新读配置。
//
// 实现分成几份：读视图与开关（views）、模型目录（catalog）、MiniMax 的余额与
// 积分（minimax）住在 lib/admin/upstreams/ 下；快照与刷新循环（health）是运行时
// 编排，住在 lib/runtime/health.ts，这里只按名字转出去。
// 这里只把名字原样交出去 —— 调用点不需要知道话是哪一份说的。

export type { UpstreamId, UpstreamSwitch } from "./upstreams/views.ts";
export {
  claimableAccounts,
  claimableLabel,
  outOfCredits,
  setAccountEnabled,
  upstreamAccountCount,
  upstreamBaseUrl,
  upstreamCooling,
  upstreamCredential,
  upstreamCredentialOf,
  upstreamModelCount,
  upstreamPolicy,
  upstreamQuota,
  upstreamQuotas,
  upstreamRegion,
  upstreamState,
  upstreamStateOf,
} from "./upstreams/views.ts";

export { catalogGroups } from "./upstreams/catalog.ts";

// WorkBuddy 的模型目录住在厂商目录里：路由要读它，不能为了目录去引管理这一层。
export { setWorkbuddyCatalog, workbuddyCatalog } from "../workbuddy/catalog.ts";


export {
  HEALTH_CACHE_MS,
  freshHealthSnapshot,
  healthRefreshing,
  healthSnapshot,
  refreshHealthSnapshot,
  refreshOneForTest,
} from "../runtime/health.ts";

export { forgetAccountSnapshot, mergeQuotas, snapshotEntry } from "../runtime/quota-rows.ts";

// The panel's own view of these shapes comes from here.
export type { BalanceView, CreditView, CredentialView, HealthSnapshot, QuotaView, TokenPlanView } from "../upstream/provider-kinds.ts";

// MiniMax 的套餐额度：就是 lib/kinds.ts 里那一份（视频窗口在那里被排掉），
// 这里只做转出，不再留一份副本 —— 两份实现迟早会走样。
export { tokenPlanView } from "../kinds/index.ts";
