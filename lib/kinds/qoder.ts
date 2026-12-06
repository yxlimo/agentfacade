// lib/kinds/qoder.ts — Qoder.
//
// One row per region: global and cn are two platforms of the same kind, each
// with its own path and its own session.

import { qoderCatalogModels } from "../catalog/catalog-models.ts";
import {
  currentHealthSnapshot,
  fromUpstreamStatus,
  refusedByCurrentSession,
  type ProviderKind,
  sessionOnlyPlan,
  vendorProbeOf,
  type CreditLotView,
  type HealthSnapshot,
  type ProviderRow,
  type QuotaView,
} from "./shared.ts";
import { platformRow } from "../upstream/provider-kinds.ts";
import { CredentialState } from "../gen/agentfacade/admin/v1/admin_pb.ts";
import { loadSession as loadQoderSession, qoderStatus, regionOf as qoderRegionOf } from "../qoder/auth.ts";
import { refreshSession as refreshQoderSession } from "../qoder/auth.ts";
import { qoderModelsForRegion } from "../qoder/models.ts";
import { ENDPOINTS as QODER_ENDPOINTS, LEGACY_PATH as QODER_LEGACY_PATH } from "../qoder/auth.ts";
import { runQoderBenefits } from "../qoder/benefits.ts";

/** 这一账号问额度的那一次结论。 */
function qoderProbe(providerId: string, snapshot: HealthSnapshot | null | undefined) {
  return vendorProbeOf(platformRow(snapshot, "qoder", providerId).quota);
}

/** 上游拒的是不是现在这一把令牌。 */
function qoderRefused(providerId: string, snapshot?: HealthSnapshot | null): boolean {
  const loginAtMs = Number(loadQoderSession(providerId)?.loginAtMs ?? 0);
  return refusedByCurrentSession([qoderProbe(providerId, snapshot ?? currentHealthSnapshot())], loginAtMs);
}

function qoderQuotas(provider: ProviderRow, snapshot: HealthSnapshot): QuotaView[] {
  const probe = qoderProbe(provider.id, snapshot);
  // 没问过、被拒、没问到：不许摆一张 0 卡把「不知道」写成「用完了」。
  if (probe && probe.state !== "ok") return [];
  const credits = platformRow(snapshot, "qoder", provider.id).credits as any;
  if (!credits) return [];
  const resetsAt = credits.resetsAt ? Date.parse(String(credits.resetsAt)) : 0;
  const planRemaining = Number(credits.plan?.remaining ?? 0);
  const lots: CreditLotView[] = [
    {
      id: `qoder-${provider.region}-plan`,
      sourceLabel: "套餐额度",
      remaining: planRemaining,
      expiresAt: resetsAt,
      // 这一池自己说了算：套餐用光了就是用光了。加油包还有多少不影响它。
      status: planRemaining > 0 ? "可用" : "已用尽",
    },
  ];
  if (Number(credits.addOn?.remaining ?? 0) > 0) {
    lots.push({
      id: `qoder-${provider.region}-addon`,
      sourceLabel: "加油包",
      remaining: Number(credits.addOn?.remaining ?? 0),
      expiresAt: 0,
      status: "可用",
    });
  }
  return [
    {
      upstreamId: provider.platform,
      accountId: provider.id,
      credits: {
        total: Number(credits.plan?.total ?? 0) + Number(credits.addOn?.total ?? 0),
        used: Number(credits.plan?.used ?? 0) + Number(credits.addOn?.used ?? 0),
        remaining: Number(credits.plan?.remaining ?? 0) + Number(credits.addOn?.remaining ?? 0),
        lots,
        note: "平台积分",
      },
    },
  ];
}

export const qoderKind: ProviderKind = {
  kind: "qoder",
  label: "Qoder",
  login: "device",
  needsRegion: true,
  regions: ["global", "cn"],
  // 一行就是一个账号（两个区是两行）。
  policies: ["single", "fallback"],
  baseUrl: (provider) => {
    const region = provider.region === "cn" ? "cn" : "global";
    // The panel shows the base requests go to, not the full endpoint: the path is
    // the protocol's, and it is the same in both regions.
    return QODER_ENDPOINTS[region].inferLegacy.slice(0, -QODER_LEGACY_PATH.length);
  },
  // 推理用的就是登录会话：access token 本身是推理凭据。
  inferWith: "session",
  // 凭据只有登录会话。
  credentials: sessionOnlyPlan({
    title: "Qoder 的凭据",
    refused: (accountId) => qoderRefused(accountId),
  }),
  credential: (provider) => {
    const view = fromUpstreamStatus(qoderStatus(provider.id), "session");
    if (!qoderRefused(provider.id)) return view;
    return { ...view, status: CredentialState.ERROR, detail: "令牌被上游拒绝，需重新登录" };
  },
  models: (provider) => qoderCatalogModels(qoderModelsForRegion(qoderRegionOf(provider.id))),
  quotas: (provider, snapshot) => qoderQuotas(provider, snapshot),
  benefits: (provider) => runQoderBenefits(provider.id),
  // 客户端自己按时间表换令牌，网关也这样（见 lib/runtime/periodic.ts）。
  refresh: async (provider) => {
    await refreshQoderSession(provider.id);
  },
  outOfCredits: (provider, snapshot) => {
    // The platform's own flag decides. The plan (the free part) running out
    // is not the end: the credits bought on top are a separate pool, and the
    // platform still serves the account while they are there — it says so
    // with quotaExceeded: false.
    const mine = platformRow(snapshot, "qoder", provider.id);
    const quota = mine.credits as any;
    if (!quota) return false;
    if (quota.quotaExceeded === true) return true;
    // No flag: fall back to both pools being empty.
    const plan = quota.plan as any;
    const addOn = quota.addOn as any;
    const planLeft = plan && Number(plan.total ?? 0) > 0 ? Number(plan.remaining ?? 0) : null;
    const addOnLeft = addOn && Number(addOn.total ?? 0) > 0 ? Number(addOn.remaining ?? 0) : null;
    if (planLeft !== null && addOnLeft !== null) return planLeft <= 0 && addOnLeft <= 0;
    return false;
  },
  recoverAt: (provider, snapshot) => {
    // 套餐额度的重置时间：平台自己报的那个。
    const mine = platformRow(snapshot, "qoder", provider.id);
    const credits = mine.credits as any;
    if (!credits?.resetsAt) return null;
    const at = Date.parse(String(credits.resetsAt));
    return Number.isFinite(at) && at > Date.now() ? at : null;
  },
};
