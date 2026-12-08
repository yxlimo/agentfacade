// test/admin/upstreams/views.ts — 平台那一层读到的两件事：名下有几个账号有可领
// 额度，以及平台行上的插件状态（Upstream.plugin）。
//
//   node --experimental-strip-types test/admin/upstreams/views.ts
//
// 离线：临时数据目录、假账号、手写的健康快照。面板打开时不能因此多问上游，
// 这里也只走快照（lib/admin/upstreams/views.ts 的 claimableAccounts）。
//
// 反证：把 claimableAccounts 恒返回 0 → 第一组红；把 service（门面或分片）里的赋值
// 改成 0 → 第二组红。插件那一格：让 platformMessage() 恒不填 plugin → 逐字段对拍
// 与 qiniu/xinghuo 那几条红；把 missing 写死成 [] → 同上红。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../../shared/harness.ts";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "admin-claimable-"));
process.env.FACADE_DATA_DIR = DATA_DIR;

const { claimableAccounts, claimableLabel } = await import("../../../lib/admin/upstreams/views.ts");
const { putHealthSnapshot, clearHealthSnapshot } = await import("../../../lib/core/health-cache.ts");
const { addAccount, listProviders } = await import("../../../lib/platform/providers.ts");
const { ensureSimulatedPlatform } = await import("../../shared/simulated-platform.ts");


type Claim = {
  state: string;
  message: string;
  at: number;
  offers?: number;
  offerName?: string;
  offerPriority?: number;
};

function snapshotOf(claims: Record<string, Claim>) {
  const zcode: Record<string, { quota: null; claim: Claim }> = {};
  for (const [id, claim] of Object.entries(claims)) zcode[id] = { quota: null, claim };
  return { qoder: {}, minimax: {}, zcode, workbuddy: {}, plugins: {} };
}

// Startup no longer seeds simulated clients: the test owns the platform row.
ensureSimulatedPlatform("zcode");

const first = addAccount({ platform: "zcode", alias: "可领" });
const second = addAccount({ platform: "zcode", alias: "已领" });
if (!first.ok || !first.id || !second.ok || !second.id) {
  console.log("  FAIL 造不出两个 zcode 账号");
  process.exitCode = 1;
} else {
  const rows = listProviders().filter((row) => row.kind === "zcode");
  check("两个 zcode 账号", rows.length === 2, JSON.stringify(rows.map((row) => row.id)));

  // 一个 offers=1 未领；另一个 offers=1 但已经领到了 —— 后者不该再提醒。
  putHealthSnapshot(
    snapshotOf({
      [first.id]: {
        at: 1,
        state: "none",
        message: "",
        offers: 1,
        offerName: "WEEKEND BUILD",
        offerPriority: 50,
      },
      [second.id]: {
        at: 1,
        state: "claimed",
        message: "",
        offers: 1,
        offerName: "SHOULD NOT SHOW",
        offerPriority: 10,
      },
    }),
  );
  check(
    "未领的算一个，claimed 的不算 → 1",
    claimableAccounts(rows) === 1,
    String(claimableAccounts(rows)),
  );
  check(
    "活动名取未领那一格的上游原话",
    claimableLabel(rows) === "WEEKEND BUILD",
    claimableLabel(rows),
  );

  // 两个账号都可领：活动名按 offer priority 最小的那个挑。
  putHealthSnapshot(
    snapshotOf({
      [first.id]: {
        at: 1,
        state: "none",
        message: "",
        offers: 2,
        offerName: "LATER OFFER",
        offerPriority: 70,
      },
      [second.id]: {
        at: 1,
        state: "captcha",
        message: "",
        offers: 1,
        offerName: "EARLIER OFFER",
        offerPriority: 10,
      },
    }),
  );
  check(
    "两个账号都可领 → 2 个，名字取 priority 最小的",
    claimableAccounts(rows) === 2 && claimableLabel(rows) === "EARLIER OFFER",
    `${claimableAccounts(rows)}/${claimableLabel(rows)}`,
  );

  // 都不行 → 0。
  putHealthSnapshot(
    snapshotOf({
      [first.id]: { at: 2, state: "none", message: "", offers: 0 },
      [second.id]: { at: 2, state: "already", message: "", offers: 3 },
    }),
  );
  check(
    "一个 0、一个 already → 0，活动名也是空串",
    claimableAccounts(rows) === 0 && claimableLabel(rows) === "",
    `${claimableAccounts(rows)}/${claimableLabel(rows)}`,
  );

  // 问不到（没有 offers 这一格）也不能当成有。
  putHealthSnapshot(
    snapshotOf({
      [first.id]: { at: 3, state: "missing_device", message: "" },
      [second.id]: { at: 3, state: "failed", message: "" },
    }),
  );
  check(
    "问不到（offers 没写）→ 0，不是「有」",
    claimableAccounts(rows) === 0 && claimableLabel(rows) === "",
    String(claimableAccounts(rows)),
  );

  // 没有快照 → 0。
  clearHealthSnapshot();
  check(
    "没有快照 → 0，名字空串",
    claimableAccounts(rows) === 0 && claimableLabel(rows) === "",
    String(claimableAccounts(rows)),
  );
}

// 面板那一条必须真的把这一格填进去（helper 自己对了但没人调也会白做）。
// 面板那一条必须真的把这一格填进去（helper 自己对了但没人调也会白做）。
// 面板实现拆成了门面 + lib/admin/service/ 下的分片，这一格写在哪一份里随拆分走，
// 断言只认「赋值存在」，不认它落在哪个文件 —— 搜整个 service 模块。
const serviceDir = path.join(import.meta.dirname, "../../..", "lib", "admin", "service");
const serviceSource = [
  path.join(import.meta.dirname, "../../..", "lib", "admin", "service.ts"),
  ...fs.existsSync(serviceDir)
    ? fs.readdirSync(serviceDir, { recursive: true })
        .filter((f) => String(f).endsWith(".ts"))
        .map((f) => path.join(serviceDir, String(f)))
    : [],
].map((f) => fs.readFileSync(f, "utf8")).join("\n");
check(
  "面板 Upstream.claimableAccounts 用的是快照判据",
  /claimableAccounts:\s*claimableAccounts\(rows\)/.test(serviceSource),
  "",
);
check(
  "面板 Upstream.claimableLabel 用的是快照判据",
  /claimableLabel:\s*claimableLabel\(rows\)/.test(serviceSource),
  "",
);
const protoSource = fs.readFileSync(
  path.join(import.meta.dirname, "../../..", "proto", "agentfacade", "admin", "v1", "admin.proto"),
  "utf8",
);
check(
  "契约里两格分别是 35 / 36 号",
  /int32 claimable_accounts = 35;/.test(protoSource) &&
    /string claimable_label = 36;/.test(protoSource),
  "",
);

/* ------------------------------------------------------------------ *
 * 平台行上的插件状态（Upstream.plugin）
 *
 * 插件是平台这一层的声明：登记了哪些扩展点、缺了哪些、登记有没有失败。读数只有
 * 一处（lib/upstream/plugin-registries.ts 的 pluginStatus），视图只许原样透出 ——
 * 所以这里拿它与平台行逐字段对拍，不手写期望列表。
 * ------------------------------------------------------------------ */

// 组合根：插件是它在第一次查询时登记的（lib/runtime/platform-modules.ts）。
// 视图自己在第一次问 pluginStatus 时会触发登记，但触发链是「谁先问谁跑」——
// 这个用例要的是生产里那一份，所以显式引它。
await import("../../../lib/runtime/platform-modules.ts");
const { pluginStatus } = await import("../../../lib/upstream/plugin-registries.ts");
const { platformPluginOf } = await import("../../../lib/upstream/platform-plugin.ts");
const { platformMessages } = await import("../../../lib/admin/service/platform-view.ts");
const { createOpenPlatform } = await import("../../../lib/platform/open-platforms.ts");

// 两个现成的缺件平台：七牛云只登记了额度，星火一件都没登记。
for (const [id, label] of [
  ["qiniu", "七牛云"],
  ["xinghuo", "讯飞星火"],
] as const) {
  const made = createOpenPlatform({ id, label, baseUrl: `https://${id}.test/v1` });
  check(`建得出 ${id} 的平台行`, made.ok, JSON.stringify(made));
}

const messages = platformMessages();
const byId = new Map(messages.map((message) => [message.id, message]));
check("平台列表里有 zcode", byId.has("zcode"), JSON.stringify([...byId.keys()]));

// 逐字段对拍：顺序也算（列表是扩展点表的顺序，不是集合）。
const disagreed: string[] = [];
for (const message of messages) {
  const status = pluginStatus(message.id);
  const plugin = message.plugin;
  if (!platformPluginOf(message.id)) {
    // 没登记插件的平台不填这一格（空比「全都缺」的假状态诚实）。
    if (plugin) disagreed.push(`${message.id}: 没有插件却填了这一格`);
    continue;
  }
  if (!plugin) {
    disagreed.push(`${message.id}: 有插件却没填这一格`);
    continue;
  }
  const same =
    plugin.id === status.id &&
    plugin.registered.join(",") === status.registered.join(",") &&
    plugin.missing.join(",") === status.missing.join(",") &&
    plugin.state === status.state &&
    plugin.why === status.why;
  if (!same) disagreed.push(`${message.id}: ${JSON.stringify(plugin)} ≠ ${JSON.stringify(status)}`);
}
check("每个平台行的 plugin 与 pluginStatus(id) 逐字段一致", disagreed.length === 0, disagreed.join("；"));

const qiniuPlugin = byId.get("qiniu")?.plugin;
check("qiniu 那一格填上了", Boolean(qiniuPlugin), JSON.stringify(qiniuPlugin));
check(
  "qiniu 一件登记、九件缺（只登记了额度）",
  qiniuPlugin?.registered.length === 1 && qiniuPlugin?.missing.length === 9,
  `${qiniuPlugin?.registered.join(",")} / ${qiniuPlugin?.missing.length} 缺`,
);
const xinghuoPlugin = byId.get("xinghuo")?.plugin;
check(
  "xinghuo 一件都没登记、十件全缺",
  xinghuoPlugin?.registered.length === 0 && xinghuoPlugin?.missing.length === 10,
  `${xinghuoPlugin?.registered.length} / ${xinghuoPlugin?.missing.length}`,
);

// 缺件的名字得是真的扩展点名，不是编的：从声明处读那份名单（
// lib/upstream/plugin-registries.ts 的 KNOWN_CAPABILITIES），手里不抄第二份。
// 为什么不拿「别家登记过」当证人：catalogRefresh 是由开放平台的工厂登记的，
// 没有任何插件在 apply 里登记它 —— 拿登记当证人会把真名字判成假名字。
const registrySource = fs.readFileSync(
  path.join(import.meta.dirname, "../../..", "lib", "upstream", "plugin-registries.ts"),
  "utf8",
);
const declaredBlock = /const KNOWN_CAPABILITIES[^=]*=\s*\[([\s\S]*?)\]/.exec(registrySource)?.[1] ?? "";
const declaredNames = [...declaredBlock.matchAll(/"([A-Za-z]+)"/g)].map((match) => match[1]);
const universe = new Set(
  messages.flatMap((message) =>
    message.plugin ? [...message.plugin.registered, ...message.plugin.missing] : [],
  ),
);
const missingNames = [...(qiniuPlugin?.missing ?? []), ...(xinghuoPlugin?.missing ?? [])];
check("扩展点表声明了十项", declaredNames.length === 10, JSON.stringify(declaredNames));
check("扩展点一共十项", universe.size === 10, JSON.stringify([...universe]));
check(
  "缺件的名字都在扩展点表里（不是编的）",
  missingNames.every((name) => declaredNames.includes(name)),
  missingNames.filter((name) => !declaredNames.includes(name)).join(","),
);
check(
  "读数里的十项与声明里的十项是同一组",
  [...universe].every((name) => declaredNames.includes(name)),
  [...universe].filter((name) => !declaredNames.includes(name)).join(","),
);
check(
  "两家的缺件合起来就是十项（谁也不缺一个编出来的名字）",
  new Set(missingNames).size === 10,
  JSON.stringify([...new Set(missingNames)]),
);

// 线上形状：答复按线上同一份选项序列化（lib/admin/dispatch.ts 的
// ADMIN_JSON_OPTIONS，http.ts 也用它），所以面板读到的就是这里序列化出来的。
// proto3 默认不写零值，面板分不清「没有这一格」与「这一格是空的」—— 这里钉住
// 空数组照写、空串照写，面板拿到的形状不随字段有没有内容而变。
const { toJson } = await import("@bufbuild/protobuf");
const { ADMIN_JSON_OPTIONS } = await import("../../../lib/admin/dispatch.ts");
const { PluginStatusSchema } = await import("../../../lib/gen/agentfacade/admin/v1/admin_pb.ts");
// 这一格没填时别让 toJson 崩掉：让下面三条断言自己红，红得看得懂。
const wire = (
  xinghuoPlugin ? toJson(PluginStatusSchema, xinghuoPlugin, ADMIN_JSON_OPTIONS) : {}
) as Record<string, unknown>;
check(
  "线上形状里空的 repeated 是 []（不省、不是 null）",
  Array.isArray(wire.registered) && wire.registered.length === 0,
  JSON.stringify(wire.registered),
);
check(
  "线上形状里 missing 十项一个不少",
  Array.isArray(wire.missing) && wire.missing.length === 10,
  JSON.stringify(wire.missing),
);
check(
  "线上形状里 state 是原话、why 是空串（零值也写出来）",
  wire.state === "active" && wire.why === "",
  JSON.stringify([wire.state, wire.why]),
);

fs.rmSync(DATA_DIR, { recursive: true, force: true });

finish();
