// test/shared/vendor-conclusion.ts — 厂商 kind 的额度探测结论：三家共用的夹具。
//
//   夹具本身不是被测主体：这里只提供假上游与账号行，断言写在各自的测试文件里
//   （test/kinds/minimax.ts、test/kinds/qoder.ts、test/kinds/workbuddy.ts）。

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export type Mode = "ok" | "unauthorized" | "forbidden" | "server-error";
export type KindName = "minimax" | "qoder" | "workbuddy";

export interface VendorSpec {
  kind: KindName;
  /** 账号行挂在哪个平台上 */
  platform: string;
  /** 快照里这一家的桶 */
  bucket: string;
  /** 桶里额度结论那一格的名字 */
  probeField: string;
  /** 假上游答的正文 */
  body: unknown;
  /** 这一家的会话（写进 store 的那一格） */
  session: Record<string, unknown>;
  /** 这一家的上游地址由哪些环境变量说了算 */
  baseEnvs: string[];
  basePath: string;
}

/**
 * 三家的形状都不同：桶的名字、结论那一格的名字、会话字段、答复正文各是各的。
 */
export const VENDOR_SPECS: Record<KindName, VendorSpec> = {
  minimax: {
    kind: "minimax",
    platform: "minimax",
    bucket: "minimax",
    probeField: "tokenPlanProbe",
    baseEnvs: ["MINIMAX_API_BASE"],
    basePath: "/mm",
    body: {
      base_resp: { status_code: 0 },
      available_amount: 12,
      model_remains: [
        {
          model_name: "general",
          current_interval_total_percent: "100%",
          current_interval_used_percent: "20%",
          current_weekly_total_percent: "100%",
          current_weekly_used_percent: "10%",
        },
      ],
    },
    session: {
      accessToken: "mm-TESTONLY", // privacy:allow — fabricated sample
      refreshToken: "mm-refresh-TESTONLY", // privacy:allow — fabricated sample
      expiresAtMs: Date.now() + 3_600_000,
      generation: 1,
    },
  },
  qoder: {
    kind: "qoder",
    platform: "qoder",
    bucket: "qoder",
    probeField: "quota",
    baseEnvs: ["QODER_CN_OPENAPI_BASE", "QODER_GLOBAL_OPENAPI_BASE"],
    basePath: "/qd",
    body: {
      userQuota: { total: 100, used: 20, remaining: 80 },
      addOnQuota: { total: 0, used: 0, remaining: 0 },
      isQuotaExceeded: false,
    },
    session: {
      schemaVersion: 1,
      region: "global",
      clientId: "test-client",
      accessToken: "dt-TESTONLY", // privacy:allow — fabricated sample
      refreshToken: "drt-TESTONLY", // privacy:allow — fabricated sample
      userId: "test-user",
      expiresAtMs: Date.now() + 3_600_000,
      refreshExpiresAtMs: Date.now() + 86_400_000,
      generation: 1,
    },
  },
  workbuddy: {
    kind: "workbuddy",
    platform: "workbuddy-cn",
    bucket: "workbuddy",
    probeField: "resources",
    baseEnvs: ["WORKBUDDY_CHAT_BASE"],
    basePath: "/wb",
    body: {
      data: {
        daily_credit: 10,
        today_credit: 0,
        total_credits: 500,
        streak_days: 3,
        today_checked_in: false,
        CreditGroups: [
          { Kind: "plan", Name: "套餐", CycleTotalCapacity: 500, CycleRemainCapacity: 400, CycleUsedCapacity: 100 },
        ],
        TotalCredits: 500,
      },
    },
    session: {
      schemaVersion: 1,
      accessToken: "wb-TESTONLY", // privacy:allow — fabricated sample
      refreshToken: "wb-refresh-TESTONLY", // privacy:allow — fabricated sample
      expiresAtMs: Date.now() + 3_600_000,
      domain: "www.workbuddy.cn",
      generation: 1,
    },
  },
};

/**
 * 一家的假上游：一个服务，按路径前缀认这一家。
 */
export async function startFakeVendorUpstream(spec: VendorSpec): Promise<{
  base: string;
  setMode: (mode: Mode) => void;
  close: () => void;
}> {
  let mode: Mode = "ok";
  const fake = http.createServer((req, res) => {
    const url = req.url ?? "";
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const mine = url.startsWith(spec.basePath) || url.includes(spec.kind);
    if (!mine) return send(404, {});
    if (mode === "unauthorized") return send(401, { msg: "token rejected" });
    if (mode === "forbidden") return send(403, { msg: "token rejected" });
    if (mode === "server-error") return send(500, { msg: "boom" });
    return send(200, spec.body);
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  return {
    base,
    setMode: (next) => {
      mode = next;
    },
    close: () => fake.close(),
  };
}

/** 这一家的地址在模块加载时读，所以要在 import 之前设好。 */
export function pointVendorBaseAt(spec: VendorSpec, base: string): void {
  for (const env of spec.baseEnvs) {
    process.env[env] = `${base}${spec.basePath}`;
  }
}

/** 一个临时数据目录：离线跑，不碰真库。 */
export function makeDataDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
