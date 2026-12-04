// test/system/session-balance.ts — 根路由 balance 策略的整流程自测（全部离线）。
//
//   node --experimental-strip-types test/system/session-balance.ts
//
// 覆盖（整流程：假上游 + 真网关）：
//   1. 400：balance 模型没有会话标识 → 400 且提到 SESSION_HEADER；
//      single 模型没有会话标识 → 照常路由；
//   2. HTTP 层：balance 的粘性、份额、降级确定性。
//
// 纯函数那几节按主体拆走了，别再搬回来：
//   会话标识的提取与卫生判据 → test/route/session-id.ts
//   HRW 粘性 / 比例 / 降级确定性 → test/router/selection.ts
//
// 假上游只有 Qoder 那一个：400 发生在任何上游调用之前，上游只是让
// 「single 照常路由」这一半有个能答话的地方。

import "../shared/data-dir-setup.ts";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeQoder } from "../shared/fake-qoder-upstream.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SERVICE = "/agentfacade.admin.v1.AdminService";

import { check, section, finish, startGateway, type Gateway } from "../shared/harness.ts";

/* ------------------------------------------------------------------ *
 * 一、handler 级：balance 没有会话 → 400；single 没有会话 → 照常路由
 * ------------------------------------------------------------------ */

section("handler 级（假上游 + 真网关）");

const fake = await startFakeQoder();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-balance-"));

execFileSync(
  process.execPath,
  ["--experimental-strip-types", "test/shared/aggregate-setup.ts", "seed"],
  { cwd: ROOT, env: { ...process.env, FACADE_DATA_DIR: dataDir }, stdio: "ignore" },
);

const gw: Gateway = await startGateway({
  dataDir,
  env: {
    BENEFITS_DISABLED: "1",
    QODER_GLOBAL_LEGACY_BASE: `${fake.base}/qoder-global-legacy`,
    QODER_GLOBAL_OPENAPI_BASE: `${fake.base}/openapi-global`,
    QODER_LEGACY_RETRY_MS: "50",
  },
});
const token = fs.readFileSync(path.join(gw.dataDir, "admin-token"), "utf8").trim();

/** 面板答复里一个上游那一行（ListUpstreams 的）。 */
interface UpstreamRow {
  id?: string;
  /** 这个上游名下的账号。 */
  accounts?: { id?: string }[];
}

/** 面板答复的正文：这些用例读得到的那几个字段。 */
interface AdminAnswer {
  /** 上游列表。 */
  upstreams?: UpstreamRow[];
  /** 保存下来的模型行的 id。 */
  id?: string;
  /** 答复不是 JSON 时的原文。 */
  raw?: string;
  /** 答复不是 JSON 时的状态码。 */
  httpStatus?: number;
}

/** /v1/models 的答复：这些用例读得到的那几个字段。 */
interface ModelList {
  data?: { id?: string }[];
}

async function admin(method: string, body: unknown = {}): Promise<AdminAnswer> {
  const res = await fetch(`${gw.base}${SERVICE}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text, httpStatus: res.status };
  }
}

async function chat(model: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${gw.base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "say ok" }], ...extra }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
}

async function publish(id: string, strategy: string): Promise<AdminAnswer> {
  return admin("SavePublishedModel", {
    model: {
      id,
      displayName: id,
      enabled: true,
      strategy,
      targets: [
        { groupName: "qoder", upstreamModel: "GLM-5.3", weight: 7, position: 0, enabled: true },
        { groupName: "qoder", upstreamModel: "DeepSeek-V4-Pro", weight: 3, position: 1, enabled: true },
      ],
    },
  });
}

{
  const seeded = await admin("ListUpstreams", {});
  const qoderRow = (seeded.upstreams ?? []).find((u) => u.id === "qoder");
  const qoderAccount = (qoderRow?.accounts ?? [])[0];
  check("Qoder 有一个账号可开", Boolean(qoderAccount?.id), JSON.stringify(qoderRow?.accounts ?? []));
  await admin("SetAccountEnabled", { accountId: qoderAccount?.id ?? "qoder", enabled: true });

  const savedBalance = await publish("bal-model", "balance");
  const savedSingle = await publish("single-model", "single");
  check("balance 模型发布成功", savedBalance.id === "bal-model", JSON.stringify(savedBalance));
  check("single 模型发布成功", savedSingle.id === "single-model", JSON.stringify(savedSingle));

  // balance + 无会话标识 → 400，正文提到 SESSION_HEADER，不碰上游
  fake.reset();
  const refused = await chat("bal-model");
  check("balance 没有会话标识 → 400", refused.status === 400, `${refused.status} ${refused.text.slice(0, 200)}`);
  check("400 正文提到 SESSION_HEADER", refused.text.includes("SESSION_HEADER"), refused.text.slice(0, 300));
  check("400 正文列了试过的头名", refused.text.includes("x-claude-code-session-id"), refused.text.slice(0, 300));
  check("400 没有碰上游", fake.seen.length === 0, String(fake.seen.length));

  // balance + 带会话标识 → 正常路由
  fake.reset();
  const ok = await chat("bal-model", { "x-claude-code-session-id": "sess-live-1" });
  check("balance 带会话标识 → 照常路由", ok.status === 200, `${ok.status} ${ok.text.slice(0, 200)}`);
  check("确实打到了上游", fake.seen.length > 0, String(fake.seen.length));

  // single + 无会话标识 → 照常路由（不 400）
  fake.reset();
  const single = await chat("single-model");
  check("single 没有会话标识 → 照常路由", single.status === 200, `${single.status} ${single.text.slice(0, 200)}`);

  // balance + 只有 body 兜底 → 也通
  fake.reset();
  const bodyKey = await chat("bal-model", {}, { prompt_cache_key: "pc-live" });
  check("balance 只有 body 兜底 → 照常路由", bodyKey.status === 200, `${bodyKey.status} ${bodyKey.text.slice(0, 200)}`);

  // 别的模型不受影响：single 仍可用（上面已经验证），models 列表仍完整
  const listed = (await fetch(`${gw.base}/v1/models`).then((r) => r.json())) as ModelList;
  const ids = (listed.data ?? []).map((m) => m.id);
  check("两个模型都还在 /v1/models 里", ids.includes("bal-model") && ids.includes("single-model"), ids.join(","));
}

/* ------------------------------------------------------------------ *
 * 二、HTTP 层：balance 的粘性、份额、降级（真网关 + 假上游）
 * ------------------------------------------------------------------ */

// 上面几节量的是纯函数算出什么；这里量的是客户端发请求之后上游真正收到什么
// bal-model 已在上一段发布：两个 qoder 目标 GLM-5.3(7) 与 DeepSeek-V4-Pro(3)

section("HTTP：balance 粘性（同一会话 5 次，上游模型名一致）");

{
  fake.reset();
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await chat("bal-model", { "x-claude-code-session-id": "sess-sticky-1" });
    statuses.push(res.status);
  }
  const models = fake.seen.map((s) => s.model);
  check("HTTP 粘性：5 次都成功", statuses.every((s) => s === 200), statuses.join(","));
  check("HTTP 粘性：上游被叫了 5 次", fake.seen.length === 5, String(fake.seen.length));
  // 只断五次彼此相同：HRW 修好之后赢家可能换人，写死模型名会假红
  check(
    "HTTP 粘性：5 次的上游模型名互相同一",
    models.length === 5 && models[0].length > 0 && models.every((m) => m === models[0]),
    models.join(","),
  );
}

section("HTTP：balance 份额不是优先级（20 个会话，两个上游都出现）");

{
  fake.reset();
  const statuses: number[] = [];
  for (let i = 0; i < 20; i++) {
    const res = await chat("bal-model", { "x-claude-code-session-id": `sess-share-${i}` });
    statuses.push(res.status);
  }
  const models = fake.seen.map((s) => s.model);
  check("HTTP 份额：20 次都成功", statuses.every((s) => s === 200), statuses.join(","));
  check(
    "HTTP 份额：两个上游都出现过（不是按权重排序永远取第一个）",
    new Set(models).size === 2,
    [...new Set(models)].join(","),
  );
}

section("HTTP：balance 降级确定性（首选失败，同一会话三次落同一个次选）");

{
  // 先发一次，看这个会话实际落在哪个模型上（取最后一次上游调用：成功的那个）
  // HRW 修好之后赢家可能换人，所以首选必须动态探出来，不能写死
  fake.reset();
  await chat("bal-model", { "x-claude-code-session-id": "sess-failover-1" });
  const probe = fake.seen;
  const first = probe[probe.length - 1]?.model ?? "";
  check("HTTP 降级：探到了这个会话实际落的目标", first.length > 0, first);

  // 只让那个目标失败：FAILING_MODELS 的既有行为不动，测完就撤
  fake.failModels.add(first);
  const statuses: number[] = [];
  const answering: string[] = [];
  const attempted: string[][] = [];
  for (let i = 0; i < 3; i++) {
    const before = fake.seen.length;
    const res = await chat("bal-model", { "x-claude-code-session-id": "sess-failover-1" });
    statuses.push(res.status);
    const calls = fake.seen.slice(before).map((s) => s.model);
    attempted.push(calls);
    answering.push(calls[calls.length - 1] ?? "");
  }
  fake.failModels.delete(first);

  check("HTTP 降级：首选失败后三次都成功", statuses.every((s) => s === 200), statuses.join(","));
  // 每次都真的先撞了被失败的首选：证明降级被触发，而不是三次都绕开它（假绿）
  check(
    "HTTP 降级：三次都先试了被失败的首选",
    attempted.every((calls) => calls.includes(first)),
    JSON.stringify(attempted),
  );
  check("HTTP 降级：三次都落在同一个次选目标", new Set(answering).size === 1, answering.join(","));
  check(
    "HTTP 降级：次选不是失败的首选",
    answering.every((m) => m !== first && m.length > 0),
    `${answering.join(",")} / ${first}`,
  );
}

await gw.stopAndWait();
await new Promise<void>((resolve) => {
  fake.close();
  resolve();
});
fs.rmSync(dataDir, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

finish();
