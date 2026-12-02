// test/shared/fake-sessions.ts — write the sessions the offline test needs.
//
// The self-test runs against the mock upstream, but the router still wants a
// credential for every upstream it is asked to serve: without one it starts
// the device flow (which would open a browser) and answers 503.
//
// So the test writes dummy sessions into its own database — the one under
// FACADE_DATA_DIR, never the real one. The tokens are not real; the mock
// upstream does not look at them.
//
// The upstream switches live in the same database (provider.enabled), and a
// fresh install has every built-in upstream off. So this script turns on the
// ones the offline test needs — the same thing the panel's switch does.
//
//   node test/shared/fake-sessions.ts

import { setSecret } from "../../lib/store/index.ts";
import { addAccount } from "../../lib/platform/providers.ts";
import { createOpenPlatform } from "../../lib/platform/open-platforms.ts";
import { saveTokenRhythmCredential } from "../../lib/tokenrhythm/accounts.ts";
import { writeOpenPlatformKey } from "../../lib/upstream/open-platform-credentials.ts";
import { store } from "../../lib/store/index.ts";
import { insertVendorPlatform, VENDOR_QUOTA_PLUGINS } from "./vendor-platform.ts";
import { isSimulatedClientId, SIMULATED_CLIENTS } from "../../lib/upstream/platform-catalog.ts";
import "../../lib/kinds/index.ts";

const now = Date.now();
const year = now + 365 * 24 * 3600 * 1000;

function qoder(region: "global" | "cn") {
  return {
    schemaVersion: 1,
    region,
    clientId: "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
    accessToken: "dt-test-access-token",
    refreshToken: "drt-test-refresh-token",
    userId: "00000000-0000-0000-0000-000000000000",
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    machineId: "00000000-0000-4000-8000-000000000000",
    machineToken: "test-machine-token",
    machineType: "test-machine-type",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

function workBuddy() {
  return {
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    uid: "test-uid",
    nickname: "test",
    domain: "www.workbuddy.cn",
    region: "cn",
    generation: 1,
    expiresAtMs: year,
    refreshExpiresAtMs: year,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

// 一个平台下建一个账号（启动不再插行），会话与开关都挂在账号行上。
// TEST_UPSTREAMS 说这一趟要哪几个平台。
const ON = process.env.TEST_UPSTREAMS ?? "qoder,qoder-cn,workbuddy-cn";
const on = ON.split(",").map((id) => id.trim()).filter(Boolean);
const accountOf: Record<string, string> = {};
// 厂商行的常量地址是真上游；测试里真地址由 test/shared/serve.ts 的 env 说
// （如 TOKENRHYTHM_INFER_BASE 指向假上游）。有 env 就盖掉常量，别让离线测试
// 打真上游。别的厂商还没进 TEST_UPSTREAMS 矩阵；进来的照这个样子给 env。
const VENDOR_ENV_BASE: Record<string, string> = {
  tokenrhythm: "TOKENRHYTHM_INFER_BASE",
};
for (const platform of on) {
  // Startup seeds no platform rows, so the test creates the shape it needs:
  // vendor rows keep the post-migration form, simulated clients come from the catalog.
  if (platform in VENDOR_QUOTA_PLUGINS) {
    const envName = VENDOR_ENV_BASE[platform];
    const envBase = envName ? process.env[envName] : undefined;
    insertVendorPlatform(platform, platform, envBase ? { baseUrl: envBase } : {});
  } else {
    if (!isSimulatedClientId(platform)) {
      throw new Error(`TEST_UPSTREAMS 里的 ${platform} 既不是模拟客户端也不是已知厂商平台`);
    }
    // Nothing seeds simulated clients now, so the platform row must exist before
    // addAccount can attach an account to that id. Read id/kind/label from the
    // catalog instead of a second list that would drift from the product.
    const preset = SIMULATED_CLIENTS.find((client) => client.id === platform);
    if (!preset) throw new Error(`TEST_UPSTREAMS 里的 ${platform} 不在模拟客户端目录里`);
    const created = createOpenPlatform({
      id: platform,
      label: preset.label,
      baseUrl: "",
      kind: preset.kind,
    });
    // Re-running the same test against the same data directory keeps the row.
    if (!created.ok && created.code !== "PLATFORM_ALREADY_EXISTS") {
      throw new Error(`建不了 ${platform} 的平台行：${created.message}`);
    }
  }
  const made = addAccount({ platform, alias: "测试账号" });
  if (!made.ok || !made.id) throw new Error(`加不了 ${platform} 的账号：${made.message}`);
  accountOf[platform] = made.id;
}

/** MiniMax Code 的会话：形状与真的那份一致（刷新时会按字段读）。 */
function miniMax() {
  return {
    schemaVersion: 1,
    clientId: "mcode-public",
    audience: "agent-backend",
    scopes: ["agent.default"],
    region: "cn",
    accessToken: "test-token",
    refreshToken: "test-refresh",
    tokenType: "Bearer",
    expiresAtMs: year,
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

// 会话挂在账号行上：qoder 两个区各一份，workbuddy 一份，minimax 一份。
if (accountOf["qoder"]) setSecret(`session:provider:${accountOf["qoder"]}`, "session", qoder("global"));
if (accountOf["qoder-cn"]) setSecret(`session:provider:${accountOf["qoder-cn"]}`, "session", qoder("cn"));
if (accountOf["workbuddy-cn"]) {
  setSecret(`session:provider:${accountOf["workbuddy-cn"]}`, "session", workBuddy());
}
if (accountOf["minimax"]) {
  setSecret(`session:provider:${accountOf["minimax"]}`, "session", miniMax());
}
// 中转站：转发走通用 openai 路径，推理 key 在迁移后的位置（key:provider:<账号>:key）；
// 钱包那一段（账号密码，查余额用）还在原来的地方，额度插件读它。都是假的，mock 不看。
if (accountOf["tokenrhythm"]) {
  saveTokenRhythmCredential(accountOf["tokenrhythm"], {
    account: "test-account%40example.com",
    password: "test-password",
    apiKey: "sk_tr_test_key_1",
  });
  writeOpenPlatformKey(accountOf["tokenrhythm"], "sk_tr_test_key_1");
}

// 开关：新装的账号默认就是开着的，这里显式写一遍，免得将来默认值变了。
for (const platform of on) {
  store().prepare("UPDATE provider SET enabled = 1 WHERE id = ?").run(accountOf[platform]);
}

console.log(`[test] 假会话写好了（qoder 全球区 / 中国区 / workbuddy 中国区），开着：${on.join("、")}`);
