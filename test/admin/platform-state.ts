// test/admin/platform-state.ts — 上游的状态、凭据状态的枚举、没公布的原因。
//
//   node --experimental-strip-types test/admin/platform-state.ts
//
// 起一个网关（上游全关，不碰任何平台），然后：
//
//   1. 凭据状态的六种说法都映射到契约里的枚举；
//   2. 上游的七种状态：关着、没登录、过期、被拒、额度用尽、正在登录、就绪；
//   3. 模型没公布的七种原因；
//   4. 上游关着的时候 ListModels 不列它的模型（那个缓存不一致的回归测试）；
//   5. 上游从关到开，目录立刻出来。
//
// 状态与原因都是「读数据库算出来的」：所以测试直接往数据库里写会话、写
// 登录会话、写 /health 的缓存，然后问网关。

import "../shared/data-dir-setup.ts";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startGateway, check, counts, finish, section } from "../shared/harness.ts";
const { simulatedPlatformInput } = await import("../shared/simulated-platform.ts");

// 每一趟一个自己的目录（mkdtemp 建的，已经干净）：几个测试同时跑时
// 不能共用一个 SQLite。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "admin-state-"));
const SERVICE = "/agentfacade.admin.v1.AdminService";



/* ------------------------------------------------------------------ *
 * 一、凭据状态的词表（不碰网关）
 * ------------------------------------------------------------------ */

section("凭据状态的枚举");

const { credentialState, credentialStateText, hasUsableCredential } = await import("../../lib/admin/credentials.ts");
const { CredentialState } = await import("../../lib/gen/agentfacade/admin/v1/admin_pb.ts");

check(
  "authenticated → CREDENTIAL_STATE_AUTHENTICATED",
  credentialState("authenticated") === CredentialState.AUTHENTICATED,
  String(credentialState("authenticated")),
);
check("missing → CREDENTIAL_STATE_MISSING", credentialState("missing") === CredentialState.MISSING);
check("expired → CREDENTIAL_STATE_EXPIRED", credentialState("expired") === CredentialState.EXPIRED);
check("error → CREDENTIAL_STATE_ERROR", credentialState("error") === CredentialState.ERROR);
check("usable → CREDENTIAL_STATE_USABLE", credentialState("usable") === CredentialState.USABLE);
check("anonymous → CREDENTIAL_STATE_ANONYMOUS", credentialState("anonymous") === CredentialState.ANONYMOUS);
check("不认识的 → CREDENTIAL_STATE_MISSING", credentialState("wat") === CredentialState.MISSING);
check(
  "枚举换成人看的词",
  credentialStateText(CredentialState.EXPIRED) === "expired" &&
    credentialStateText(CredentialState.MISSING) === "missing" &&
    credentialStateText(CredentialState.USABLE) === "usable",
  credentialStateText(CredentialState.USABLE),
);
check(
  "有能用的凭据",
  hasUsableCredential(CredentialState.AUTHENTICATED) &&
    hasUsableCredential(CredentialState.ANONYMOUS) &&
    hasUsableCredential(CredentialState.USABLE) &&
    !hasUsableCredential(CredentialState.MISSING) &&
    !hasUsableCredential(CredentialState.EXPIRED),
);

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */

/**
 * Qoder 额度问询的答案。
 *
 * 额度快照只活在网关进程内存里（不落库），所以测试不能像以前那样往库里塞
 * 一份快照 —— 得让假上游答出新数字，再让网关现问一次（GetBalance force）。
 */
let qoderQuotaRaw: unknown = {
  userQuota: { total: 100, used: 10, remaining: 90 },
  addOnQuota: { total: 0, used: 0, remaining: 0 },
  isQuotaExceeded: false,
};

const fakeUpstream = http.createServer((req, res) => {
  if (String(req.url ?? "").endsWith("/api/v2/quota/usage")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(qoderQuotaRaw));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});
await new Promise<void>((resolve) => fakeUpstream.listen(0, "127.0.0.1", () => resolve()));
const fakeBase = `http://127.0.0.1:${(fakeUpstream.address() as net.AddressInfo).port}`;

// 起网关交给共用的 helper：端口被抢就换号重试，退出时一定收尾。
// 上游全关：状态由测试自己往数据库里写。
const gw = await startGateway({
  dataDir: DATA_DIR,
  // 目录也是临时的，helper 在子进程死了之后删。
  cleanupDataDir: true,
  env: {
    QODER_GLOBAL: "",
    QODER_CN: "",
    MINIMAX_CODE: "",
    WORKBUDDY_CN: "",
    TOKENRHYTHM: "",
    QODER_GLOBAL_OPENAPI_BASE: `${fakeBase}/openapi-global`,
    QODER_GLOBAL_LEGACY_BASE: `${fakeBase}/qoder-global-legacy`,
    QODER_CN_INFER_BASE: `${fakeBase}/qoder-cn`,
    QODER_CN_OPENAPI_BASE: `${fakeBase}/openapi-cn`,
    WORKBUDDY_CN_BASE: `${fakeBase}/workbuddy`,
    WORKBUDDY_CHAT_BASE: `${fakeBase}/workbuddy`,
  },
});
const base = gw.base;

type UpstreamRow = { id: string; state?: string; credential?: { status?: string } };
type PublishedRow = { id: string; unpublishedReason?: string; published?: boolean };
type PublishedTarget = { groupName: string; upstreamModel: string; weight: number; enabled: boolean };
function cleanup(): void {
  fakeUpstream.close();
}
process.on("exit", cleanup);

check("网关起来了", (await fetch(`${base}/health`)).ok);

const token = fs.readFileSync(path.join(DATA_DIR, "admin-token"), "utf8").trim();

// Startup inserts no platform rows: the test creates the platform before adding an account.
async function addSimulatedPlatform(platform: string): Promise<void> {
  const made = await admin("AddPlatform", simulatedPlatformInput(platform));
  if (made.platform?.id !== platform && made.errorCode !== "PLATFORM_ALREADY_EXISTS") {
    throw new Error(`建不了 ${platform} 的平台行：${JSON.stringify(made)}`);
  }
}
async function addAccount(platform: string, alias = ""): Promise<string> {
  const res = await admin("AddAccount", { platform, alias });
  return String(res.id ?? "");
}

async function admin(method: string, body: unknown = {}): Promise<any> {
  const res = await fetch(`${base}${SERVICE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const errorCode = res.headers.get("buddy-error");
  const decoded = (() => {
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text };
    }
  })();
  return { ...decoded, httpStatus: res.status, ...(errorCode ? { errorCode } : {}) };
}

/** 直接写数据库：会话、登录会话、缓存。 */
function db(): DatabaseSync {
  return new DatabaseSync(path.join(DATA_DIR, "agentfacade.db"));
}

function writeSecret(id: string, kind: string, data: unknown): void {
  const conn = db();
  try {
    conn
      .prepare("INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at")
      .run(id, kind, JSON.stringify(data), Date.now());
  } finally {
    conn.close();
  }
}

function deleteSecret(id: string): void {
  const conn = db();
  try {
    conn.prepare("DELETE FROM secrets WHERE id = ?").run(id);
  } finally {
    conn.close();
  }
}

function writeCached(id: string, data: unknown): void {
  const conn = db();
  try {
    conn
      .prepare("INSERT INTO cache (id, data, at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, at = excluded.at")
      .run(id, JSON.stringify(data), Date.now());
  } finally {
    conn.close();
  }
}

function deleteCached(id: string): void {
  const conn = db();
  try {
    conn.prepare("DELETE FROM cache WHERE id = ?").run(id);
  } finally {
    conn.close();
  }
}

/** 直接往聚合表里写一个目标（面板的接口不收上游没有的模型）。 */
function writeTarget(modelId: string, group: string, upstreamModel: string, weight: number, enabled = true): void {
  const conn = db();
  try {
    conn
      .prepare(
        "INSERT INTO aggregate_target (model_id, group_name, upstream_model, weight, position, enabled) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(modelId, group, upstreamModel, weight, 0, enabled ? 1 : 0);
  } finally {
    conn.close();
  }
}

/** 把一个目标的上游模型改掉。 */
function retarget(modelId: string, upstreamModel: string): void {
  const conn = db();
  try {
    conn.prepare("UPDATE aggregate_target SET upstream_model = ? WHERE model_id = ?").run(upstreamModel, modelId);
  } finally {
    conn.close();
  }
}

/** 把一个模型的目标都删掉。 */
function deleteTargets(modelId: string): void {
  const conn = db();
  try {
    conn.prepare("DELETE FROM aggregate_target WHERE model_id = ?").run(modelId);
  } finally {
    conn.close();
  }
}

/** 一份还有效的 Qoder 会话。 */
function qoderSession(expiresInMs: number) {
  const now = Date.now();
  return {
    schemaVersion: 1,
    region: "global",
    clientId: "state-test-client",
    accessToken: "dt-state-test",
    refreshToken: "drt-state-test",
    userId: "state-test-user",
    expiresAtMs: now + expiresInMs,
    refreshExpiresAtMs: now + expiresInMs,
    machineId: "state-test-machine",
    machineToken: "state-test-machine-token",
    machineType: "test",
    generation: 1,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

/**
 * 让网关现在就问一趟上游的额度。
 *
 * 额度页上的「刷新额度」走的就是这条路：面板拿现数，不拿内存里的旧数。
 */
async function refreshQuota(): Promise<void> {
  await admin("GetBalance", { force: true });
}

async function upstreamStateOf(id: string): Promise<string> {
  const res = await admin("ListUpstreams");
  const found = (res.upstreams ?? []).find((u: UpstreamRow) => u.id === id);
  return String(found?.state ?? "");
}

/** 开关在账号上，不在平台上。 */
async function setEnabled(accountId: string, enabled: boolean): Promise<void> {
  await admin("SetAccountEnabled", { accountId, enabled });
}

/* ------------------------------------------------------------------ *
 * 二、上游的七种状态
 * ------------------------------------------------------------------ */

section("上游的状态");

// 先把这个平台下的账号建出来：账号 id 由服务起（`qoder`、`qoder-2`……）。
await addSimulatedPlatform("qoder");
const qoderAccountId = await addAccount("qoder", "Qoder 主账号");
// 账号 id 是自增数，跟平台 id 无关：后面的凭据都挂在它上面。
check("账号加得出来", /^\d+$/.test(qoderAccountId), qoderAccountId);

// 1. 开关关着。
await setEnabled(qoderAccountId, false);
check("开关关着 → UPSTREAM_STATE_DISABLED", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_DISABLED", await upstreamStateOf("qoder"));

// 2. 开着，但没有会话。
await setEnabled(qoderAccountId, true);
deleteSecret(`session:provider:${qoderAccountId}`);
deleteCached("login:state-test-pending");
check("没有会话 → UPSTREAM_STATE_NO_CREDENTIAL", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_NO_CREDENTIAL", await upstreamStateOf("qoder"));

// 3. 会话过期了。
writeSecret(`session:provider:${qoderAccountId}`, "session", qoderSession(-1000));
check("会话过期 → UPSTREAM_STATE_CREDENTIAL_EXPIRED", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_CREDENTIAL_EXPIRED", await upstreamStateOf("qoder"));

// 4. 登录被拒了（cache 里有一次失败的登录）。
writeCached("login:state-test-failed", {
  loginId: "state-test-failed",
  upstreamId: "qoder",
  accountId: qoderAccountId,
  status: "failed",
  method: "device",
  authorizationUrl: "",
  userCode: "",
  expiresAt: Date.now() + 1000,
  message: "密码不对。",
  username: "",
  site: "",
  poll: null,
  credentialId: "",
});
check("登录被拒 → UPSTREAM_STATE_CREDENTIAL_REJECTED", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_CREDENTIAL_REJECTED", await upstreamStateOf("qoder"));

// 5. 正在登录。
writeCached("login:state-test-pending", {
  loginId: "state-test-pending",
  upstreamId: "qoder",
  accountId: qoderAccountId,
  status: "pending",
  method: "device",
  authorizationUrl: "https://example.invalid/authorize",
  userCode: "ABCD-EFGH",
  expiresAt: Date.now() + 60_000,
  message: "等着授权。",
  username: "",
  site: "",
  poll: null,
  credentialId: "",
});
check("正在登录 → UPSTREAM_STATE_LOGGING_IN", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_LOGGING_IN", await upstreamStateOf("qoder"));

// 6. 额度用尽。
deleteCached("login:state-test-pending");
deleteCached("login:state-test-failed");
writeSecret(`session:provider:${qoderAccountId}`, "session", qoderSession(3600_000));
qoderQuotaRaw = {
  userQuota: { total: 100, used: 100, remaining: 0 },
  addOnQuota: { total: 0, used: 0, remaining: 0 },
  isQuotaExceeded: true,
};
await refreshQuota();
check("额度用尽 → UPSTREAM_STATE_OUT_OF_CREDITS", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_OUT_OF_CREDITS", await upstreamStateOf("qoder"));

// 6b. 套餐用完但加购还有 —— 平台说 quotaExceeded: false，那就不算用尽。
qoderQuotaRaw = {
  userQuota: { total: 300, used: 300, remaining: 0 },
  addOnQuota: { total: 100, used: 0, remaining: 100 },
  isQuotaExceeded: false,
};
await refreshQuota();
check(
  "套餐用完、加购还有 → 仍然 READY",
  (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_READY",
  await upstreamStateOf("qoder"),
);

// 7. 一切正常。
qoderQuotaRaw = {
  userQuota: { total: 100, used: 10, remaining: 90 },
  addOnQuota: { total: 0, used: 0, remaining: 0 },
  isQuotaExceeded: false,
};
await refreshQuota();
check("一切正常 → UPSTREAM_STATE_READY", (await upstreamStateOf("qoder")) === "UPSTREAM_STATE_READY", await upstreamStateOf("qoder"));

// 凭据状态本身也是枚举。
const upstreams = await admin("ListUpstreams");
const qoder = (upstreams.upstreams ?? []).find((u: UpstreamRow) => u.id === "qoder");
check(
  "凭据状态是枚举",
  qoder?.credential?.status === "CREDENTIAL_STATE_AUTHENTICATED",
  JSON.stringify(qoder?.credential),
);

/* ------------------------------------------------------------------ *
 * 三、ListModels：关着的上游不列模型
 * ------------------------------------------------------------------ */

section("模型目录");

await setEnabled(qoderAccountId, true);
const withQoder = await admin("ListModels", { upstreamId: "qoder" });
check(
  "Qoder 开着的时候列它的模型",
  (withQoder.models ?? []).length > 0,
  JSON.stringify(withQoder).slice(0, 200),
);

await setEnabled(qoderAccountId, false);
const withoutQoder = await admin("ListModels", { upstreamId: "qoder" });
check(
  "Qoder 关着的时候一个模型也不列（那个 bug 的回归测试）",
  (withoutQoder.models ?? []).length === 0,
  JSON.stringify(withoutQoder).slice(0, 200),
);

const allOff = await admin("ListModels", {});
check("所有上游都关着的时候目录是空的", (allOff.models ?? []).length === 0, JSON.stringify(allOff).slice(0, 200));

// 从关到开：立刻就有模型了。
await setEnabled(qoderAccountId, true);
const backOn = await admin("ListModels", { upstreamId: "qoder" });
check(
  "从关到开，目录立刻出来（不用重启）",
  (backOn.models ?? []).length > 0,
  JSON.stringify(backOn).slice(0, 200),
);

/* ------------------------------------------------------------------ *
 * 四、没公布的原因
 * ------------------------------------------------------------------ */

section("没公布的原因");

async function reasonOf(id: string): Promise<string> {
  const res = await admin("ListPublishedModels");
  const found = (res.models ?? []).find((m: PublishedRow) => m.id === id);
  return String(found?.unpublishedReason ?? "");
}

async function saveModel(id: string, enabled: boolean, targets: PublishedTarget[]): Promise<void> {
  const res = await admin("SavePublishedModel", {
    model: { id, displayName: id, strategy: "single", enabled, targets },
  });
  if (res?.id !== id) throw new Error(`存 ${id} 失败：${JSON.stringify(res)}`);
}

const qoderTarget = { groupName: "qoder", upstreamModel: "glm-5.3", weight: 1, enabled: true };

// 1. 模型自己被停用了。
await saveModel("r-disabled", false, [qoderTarget]);
check("模型被停用 → UNPUBLISHED_REASON_DISABLED", (await reasonOf("r-disabled")) === "UNPUBLISHED_REASON_DISABLED", await reasonOf("r-disabled"));

// 2. 目标的上游关着。
await saveModel("r-upstream-off", true, [qoderTarget]);
await setEnabled(qoderAccountId, false);
check("上游关着 → UNPUBLISHED_REASON_UPSTREAM_DISABLED", (await reasonOf("r-upstream-off")) === "UNPUBLISHED_REASON_UPSTREAM_DISABLED", await reasonOf("r-upstream-off"));

// 3. 目标被停用了。
await saveModel("r-target-off", true, [{ ...qoderTarget, enabled: false }]);
check("目标被停用 → UNPUBLISHED_REASON_TARGET_DISABLED", (await reasonOf("r-target-off")) === "UNPUBLISHED_REASON_TARGET_DISABLED", await reasonOf("r-target-off"));

// 4. 上游目录不列这个模型。
//    目录不是上游能服务什么的完整清单（5784714：workbuddy.cn 实测能答目录里
//    没有的模型），所以「目录里没有」不再算没公布的理由 —— 照样公布，理由留空。
//    面板的接口会拦没人声明过的名字，所以直接写库。
await setEnabled(qoderAccountId, true);
await saveModel("r-gone", true, [qoderTarget]);
retarget("r-gone", "no-such-model");
await saveModel("r-reload", true, [qoderTarget]); // 存一次 = 重读一次目录
check("目录里没有这个模型 → 照样公布（不是 MODEL_GONE）", (await reasonOf("r-gone")) === "", await reasonOf("r-gone"));

// 5. 上游没登录。
deleteSecret(`session:provider:${qoderAccountId}`);
await saveModel("r-no-credential", true, [qoderTarget]);
check("上游没登录 → UNPUBLISHED_REASON_NO_CREDENTIAL", (await reasonOf("r-no-credential")) === "UNPUBLISHED_REASON_NO_CREDENTIAL", await reasonOf("r-no-credential"));

// 6. 一个能用的目标都没有。
//    面板的接口不收没有目标的模型（那也是它该拦的），所以直接写库。
await saveModel("r-no-target", true, [qoderTarget]);
deleteTargets("r-no-target");
await saveModel("r-reload-3", true, [qoderTarget]); // 存一次 = 重读一次目录
check("没有目标 → UNPUBLISHED_REASON_NO_TARGET", (await reasonOf("r-no-target")) === "UNPUBLISHED_REASON_NO_TARGET", await reasonOf("r-no-target"));

// 7. 有的目标能用有的不能：公布了，理由留空。
//    权重大的那个是上游不认的模型，小的那个能用 —— 照样公布。
writeSecret(`session:provider:${qoderAccountId}`, "session", qoderSession(3600_000));
await saveModel("r-mixed", true, [qoderTarget]);
writeTarget("r-mixed", "qoder", "no-such-model", 10);
await saveModel("r-reload-2", true, [qoderTarget]); // 存一次 = 重读一次目录
const mixed = await admin("ListPublishedModels");
const mixedModel = (mixed.models ?? []).find((m: PublishedRow) => m.id === "r-mixed");
check(
  // 公布了就没有理由：契约里这个字段是 optional，没公布时才有。
  "有一个目标能用就是公布了，理由留空",
  mixedModel?.published === true && mixedModel?.unpublishedReason === undefined,
  JSON.stringify(mixedModel),
);

/* ------------------------------------------------------------------ *
 * 开放平台在面板上的状态：并入自 test/platform/open-platform-account.ts
 *
 * 那一段单独跑的时候有一个空库的前提，所以这里自己造平台与账号：状态只看
 * 这个平台，不受这个文件前面那些行的影响。
 * ------------------------------------------------------------------ */
await (async () => {
  const { createOpenPlatform } = await import("../../lib/platform/open-platforms.ts");
  const { addAccount } = await import("../../lib/platform/providers.ts");
  const { setProviderKeys } = await import("../../lib/admin/credentials.ts");
  const { platformAvailability } = await import("../../lib/platform/platform-state.ts");

  section("开放平台的状态");

  createOpenPlatform({
    id: "acme",
    label: "Acme",
    baseUrl: "https://api.acme.test/v1",
  });
  const accountId = addAccount({ platform: "acme" }).id ?? "";

  check(
    "平台是 no_credential",
    platformAvailability("acme").state === "no_credential",
    platformAvailability("acme").state,
  );

  setProviderKeys(accountId, ["sk-acme-1"]);

  check(
    "平台是 ready",
    platformAvailability("acme").state === "ready",
    platformAvailability("acme").state,
  );

  setProviderKeys(accountId, [""]);

  check(
    "平台回到 no_credential",
    platformAvailability("acme").state === "no_credential",
    platformAvailability("acme").state,
  );
})();

/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

if (counts().fail) {
  console.log("");
  console.log("--- 网关的日志 ---");
  console.log(gw.log().slice(-4000));
}
finish();
