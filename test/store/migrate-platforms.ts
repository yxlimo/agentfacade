// test/store/migrate-platforms.ts — 平台表那一步的迁移：启动不播种，全新库从零开始。
//
//   node --experimental-strip-types test/store/migrate-platforms.ts
//
// 离线：临时数据目录，不起服务，不发请求，不碰真凭据。
//
// 这一份查的是「启动不改平台表」：模拟客户端那一族不再在启动时播进行里 —— 播种
// 那一步与为它服务的墓碑表一起退场了。平台行现在只有两个来源：用户在面板上自己
// 建的那一行，和老库里本来就有的那些。
//
//   1. 全新库：启动不报错；同一个库连开两次也不报错、数据不变
//   2. 目录里的那几条不会自己出现在表里（播种没了）
//   3. 用户建的一行：重启之后原样留着（启动一个字都不改）
//   4. 老库升级：已有的行一个字段都不改，缺的行也不再被补上
//   5. 老库里的墓碑表：留着不动（不写破坏性的删表迁移），启动不报错
//   6. 删掉的行不会长回来（没有播种，就没有东西把它补回来）
//   7. 厂商 kind 退场 / quota_plugin 退场 / 自建部署的地址：迁移照旧（回归）
//
// 建表那一层（全新库里 platform 表是空的、墓碑表没了）归 test/store/schema.ts。
// 面板那条路（建平台、删平台）归另一份用例：这里的断言都落在库这一层。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { check, section, finish } from "../shared/harness.ts";

// 数据目录要在库被打开之前定下来：库是第一次用的时候才开的。
const FRESH_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-fresh-"));
process.env.FACADE_DATA_DIR = FRESH_DIR;

const { PLATFORMS, allPlatforms } = await import("../../lib/platform/platforms.ts");
const { openPlatformOf, listOpenPlatforms } = await import("../../lib/platform/open-platforms.ts");
const { SIMULATED_CLIENTS, platformCategoryOfKind } = await import(
  "../../lib/upstream/platform-catalog.ts"
);
const { store, closeStore } = await import("../../lib/store/index.ts");
const { quotaPluginForBaseUrl } = await import("../../lib/core/quota-plugin-registry.ts");
// 登记在组合根：只引叶子拿到的是函数，注册表要有人拉过组合根才有内容。
await import("../../lib/runtime/platform-modules.ts");

const { insertVendorPlatform } = await import("../shared/vendor-platform.ts");
/**
 * 表里所有平台行的样子（连时间戳一起）。
 *
 * 用 JSON 字符串比而不是逐字段比：这样「多了什么、少了什么、哪一格变了」都在
 * 一行 diff 里，重启前后有没有动过一眼看得出。
 */
function snapshot(): string {
  return JSON.stringify(
    store()
      .prepare(
        "SELECT id, label, base_url, models, models_auto, kind, region, " +
          "created_at, updated_at FROM platform ORDER BY id",
      )
      .all(),
  );
}

/** 库里有哪些表（用来断言墓碑表没有了）。 */
function tableNames(): string[] {
  const rows = store().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name?: string;
  }[];
  return rows.map((r) => String(r.name ?? ""));
}

/** 开库；抛了就把错收下（启动不该出错，出了错要看得见是哪一句）。 */
function bootError(): string {
  try {
    store();
    return "";
  } catch (e) {
    return (e as Error)?.message ?? String(e);
  }
}

/* ------------------------------------------------------------------ *
 * 一、全新库
 * ------------------------------------------------------------------ */

section("全新库");

check("全新库开起来不报错", bootError() === "", bootError());
check("代码里的模板名单是空的", PLATFORMS.length === 0, String(PLATFORMS.length));

check("列出来的平台是空的", listOpenPlatforms().length === 0, String(listOpenPlatforms().length));
check("allPlatforms() 也是空的", allPlatforms().length === 0, JSON.stringify(allPlatforms()));

// 目录里的那几条曾经是被播进行里的：现在它们只是「目录里的条目」，不是平台行。
const leaked = SIMULATED_CLIENTS.filter((c) => openPlatformOf(c.id) !== null).map((c) => c.id);
check("目录里的那几条没有自己出现在表里", leaked.length === 0, leaked.join(","));

// 幂等：同一个库连开两次，第二次不报错、数据不变。
closeStore();
check("同一个库连开两次不报错", bootError() === "", bootError());
check("连开两次之后表还是空的", store().prepare("SELECT id FROM platform").all().length === 0);

closeStore();
fs.rmSync(FRESH_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 二、用户建的一行：启动一个字都不改
 * ------------------------------------------------------------------ */

section("已有的行不被启动改写");

const KEEP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-keep-"));
process.env.FACADE_DATA_DIR = KEEP_DIR;
check("开库不报错", bootError() === "", bootError());

const now = Date.now();
const insertPlatform = store().prepare(
  "INSERT INTO platform " +
    "(id, label, base_url, models, models_auto, kind, region, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
);
// 用户在面板上建的一行：目录、地址、kind 都是用户自己写的。
insertPlatform.run(
  "user-relay",
  "用户的中转站",
  "https://relay.test/v1",
  JSON.stringify({ items: ["relay-1"], traits: {}, fetchedAt: 0 }),
  0,
  "openai",
  "",
  now,
  now,
);
// 一行厂商 kind、目录空着的行：以前那一轮播种会把它填上，重启之后它该还是那样。
insertPlatform.run(
  "vendor-keep",
  "Vendor Keep",
  "https://vendor.test/v1",
  JSON.stringify({ items: [], traits: {}, fetchedAt: 0 }),
  1,
  "qiniu",
  "",
  now,
  now,
);

const beforeRestart = snapshot();
closeStore();
check("重启不报错", bootError() === "", bootError());
check("重启之后行数不变", store().prepare("SELECT id FROM platform").all().length === 2);
check("重启之后字段不变", snapshot() === beforeRestart, snapshot());

const keptRow = openPlatformOf("vendor-keep");
check(
  "已有库的行没被启动改写（目录还是空的）",
  (keptRow?.models.items ?? []).length === 0,
  JSON.stringify(keptRow?.models),
);
check("已有库的行没被启动改写（kind 还是原样）", keptRow?.kind === "qiniu", String(keptRow?.kind));

closeStore();
fs.rmSync(KEEP_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 三、老库升级：已有的行不动，缺的行也不再补
 * ------------------------------------------------------------------ */

section("老库升级");

// 手搭一个「老库」：平台表还是没迁移之前的样子（没有 kind 与 region 两列），
// 里面已经有一行 minimax（用户改过名字），还有一行叫 qoder 的开放平台 ——
// id 跟目录里那条撞了，这种库不该有，但升级得容得下它。
const OLD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-old-"));
const OLD_FILE = path.join(OLD_DIR, "agentfacade.db");
{
  const old = new DatabaseSync(OLD_FILE);
  old.exec(
    `CREATE TABLE platform (
      id           TEXT PRIMARY KEY,
      label        TEXT NOT NULL,
      base_url     TEXT NOT NULL,
      models       TEXT NOT NULL DEFAULT '[]',
      models_auto  INTEGER NOT NULL DEFAULT 1,
      quota_plugin TEXT NOT NULL DEFAULT '',
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    )`,
  );
  // 老库里的墓碑表：留着（我们不写破坏性的删表迁移），但它不再有任何作用。
  old.exec(
    `CREATE TABLE platform_preset_removed (
      id         TEXT PRIMARY KEY,
      removed_at INTEGER NOT NULL
    )`,
  );
  const now = Date.now();
  const insert = old.prepare(
    "INSERT INTO platform (id, label, base_url, models, models_auto, quota_plugin, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run("minimax", "我改过的名字", "", "[]", 0, "", now, now);
  insert.run("qoder", "我的中转站", "https://relay.test/v1", '["relay-1"]', 0, "", now, now);
  old.prepare("INSERT INTO platform_preset_removed (id, removed_at) VALUES (?, ?)").run("minimax", 1);
  old.close();
}
process.env.FACADE_DATA_DIR = OLD_DIR;

// 打开库就是跑迁移。
check("老库开起来不报错", bootError() === "", bootError());

// 升级后表里就是老库里那两行：不多不少。缺的行不再被补上 —— 播种没了。
const upgraded = allPlatforms();
check(
  "老库里那两行还在，没有多的行被补上",
  upgraded.map((p) => p.id).sort().join(",") === "minimax,qoder",
  upgraded.map((p) => p.id).join(","),
);

const minimaxRow = openPlatformOf("minimax");
check("已有的 minimax 行没被改名", minimaxRow?.label === "我改过的名字", String(minimaxRow?.label));
check(
  "已有的 minimax 行的 kind 没被动（老库里它是默认的 openai）",
  minimaxRow?.kind === "openai",
  String(minimaxRow?.kind),
);

const qoderRow = openPlatformOf("qoder");
check(
  "叫 qoder 的开放平台没被覆盖",
  qoderRow?.label === "我的中转站" && qoderRow?.baseUrl === "https://relay.test/v1",
  JSON.stringify([qoderRow?.label, qoderRow?.baseUrl]),
);
check(
  "它的目录也没被动",
  (qoderRow?.models.items ?? []).join(",") === "relay-1",
  JSON.stringify(qoderRow?.models),
);

// 老库里的墓碑表：留着不动（删表是破坏性操作，没有收益），启动也不报错。
check("老库里的墓碑表留着没动", tableNames().includes("platform_preset_removed"), tableNames().join(","));
const legacyTombstone = store()
  .prepare("SELECT removed_at FROM platform_preset_removed WHERE id = ?")
  .get("minimax") as { removed_at?: number } | undefined;
check("墓碑里那一行也没被动", Number(legacyTombstone?.removed_at ?? 0) === 1, String(legacyTombstone?.removed_at));

closeStore();
fs.rmSync(OLD_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 四、删掉的行不会长回来
 * ------------------------------------------------------------------ */

section("删掉的行不会长回来");

const GONE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-gone-"));
process.env.FACADE_DATA_DIR = GONE_DIR;
check("开库不报错", bootError() === "", bootError());

store()
  .prepare(
    "INSERT INTO platform " +
      "(id, label, base_url, models, models_auto, kind, region, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
  .run("gone", "删掉的平台", "https://gone.test/v1", "[]", 1, "openai", "", Date.now(), Date.now());
check("删之前那一行在", openPlatformOf("gone") !== null);
store().prepare("DELETE FROM platform WHERE id = ?").run("gone");
check("删之后那一行没了", openPlatformOf("gone") === null);

closeStore();
check("重启不报错", bootError() === "", bootError());
check("重启之后那一行没长回来（没有播种）", openPlatformOf("gone") === null, "gone");
check("重启之后表还是空的", store().prepare("SELECT id FROM platform").all().length === 0);

closeStore();
fs.rmSync(GONE_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 五、厂商 kind 退场：存量行迁到 openai，凭据搬到新位置
 * ------------------------------------------------------------------ */

section("厂商 kind 退场：存量行迁到 openai");

const VENDOR_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-vendor-"));
{
  // 先开一次库拿到完整表结构，再把它改成旧库的样子：一行 kind=qiniu（地址是
  // 一台从未生效过的旧机器）、推理 key 还在 `:account` 的 apiKey 里（门户
  // cookie 与它同住一段）、user_version 归零 —— 重开库时 migrateLegacyVendorKinds
  // 就会跑。
  process.env.FACADE_DATA_DIR = VENDOR_DIR;
  const fresh = store();
  fresh
    .prepare(
      "INSERT INTO platform (id, label, base_url, models, kind, created_at, updated_at) " +
        "VALUES ('qiniu', '七牛云', 'https://stale.example/v1', ?, 'qiniu', 1, 1)",
    )
    .run(JSON.stringify({ items: ["m1"], traits: { m1: { contextWindow: 8192 } }, fetchedAt: 0 }));
  fresh
    .prepare("INSERT INTO provider (id, platform, created_at, updated_at) VALUES ('77', 'qiniu', 1, 1)")
    .run();
  fresh
    .prepare("INSERT INTO secrets (id, kind, data, updated_at) VALUES (?, 'account', ?, 1)")
    .run("key:provider:77:account", JSON.stringify({ apiKey: "sk-old-key", portalCookie: "pc=1" }));
  fresh.exec("PRAGMA user_version = 0");
  closeStore();
}

// 重开库：迁移在开库时跑。
check("重开不报错", bootError() === "", bootError());

const vendorRow = openPlatformOf("qiniu");
check("kind 改成了 openai", vendorRow?.kind === "openai", String(vendorRow?.kind));
check(
  "base_url 是七牛的常量推理地址（不是行里原来那台旧机器）",
  vendorRow?.baseUrl === "https://api.qnaigc.com/v1",
  String(vendorRow?.baseUrl),
);
check(
  "quota_plugin 列已退场（插件按地址认，地址就是迁移写进去的那台）",
  vendorRow !== null &&
    (store().prepare("PRAGMA table_info(platform)").all() as { name?: string }[]).every(
      (c) => c.name !== "quota_plugin",
    ) &&
    quotaPluginForBaseUrl(String(vendorRow?.baseUrl))?.id === "qiniu",
  `${String(vendorRow?.baseUrl)} / ${String(quotaPluginForBaseUrl(String(vendorRow?.baseUrl ?? ""))?.id)}`,
);
check(
  "models（含 traits）原样留着（目录在行里，不属于 kind）",
  (vendorRow?.models.items ?? []).join(",") === "m1" &&
    (vendorRow?.models.traits?.m1 as any)?.contextWindow === 8192,
  JSON.stringify(vendorRow?.models),
);
{
  // 推理 key 搬到开放平台读的那一处：`key:provider:<账号>:key` 的 {apiKey}。
  // 目标已有就不覆盖（ON CONFLICT DO NOTHING），这里目标本来没有。
  const moved = store()
    .prepare("SELECT data FROM secrets WHERE id = 'key:provider:77:key'")
    .get() as { data?: string } | undefined;
  check(
    "推理 key 到了 key:provider:77:key",
    JSON.parse(moved?.data ?? "{}").apiKey === "sk-old-key",
    String(moved?.data),
  );
  // 原来那段一律不动：额度插件读的就是它（门户 cookie 在里面）。
  const kept = store()
    .prepare("SELECT data FROM secrets WHERE id = 'key:provider:77:account'")
    .get() as { data?: string } | undefined;
  const keptData = JSON.parse(kept?.data ?? "{}") as Record<string, unknown>;
  check(
    ":account 的门户 cookie 还在，apiKey 也没被抹掉",
    keptData.portalCookie === "pc=1" && keptData.apiKey === "sk-old-key",
    String(kept?.data),
  );
}

// 幂等：再跑一遍迁移，什么都不要再动。
closeStore();
check("再开一次不报错", bootError() === "", bootError());
const vendorRowAgain = openPlatformOf("qiniu");
check(
  "重跑一遍迁移：行还是迁移后的样子",
  vendorRowAgain?.kind === "openai" && vendorRowAgain?.baseUrl === "https://api.qnaigc.com/v1",
  JSON.stringify([vendorRowAgain?.kind, vendorRowAgain?.baseUrl]),
);

closeStore();
fs.rmSync(VENDOR_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 六、quota_plugin 列退场（版本 4）
 * ------------------------------------------------------------------ */

section("版本 4：quota_plugin 列退场");

// 老库的形状：行上还挂着插件 id。迁移只做一件事：把那一列删掉。
//
// 地址不碰：行上的 base_url 是用户的推理地址，指到自建端点或假上游都是合法
// 且有文档的用法。地址对不上任何插件就是「没有额度」（未知），那比把用户的
// 地址改回厂商地址轻得多 —— 后者等于把请求搬到真上游。
const QP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-quota-plugin-"));
{
  process.env.FACADE_DATA_DIR = QP_DIR;
  const fresh = store();
  fresh
    .prepare(
      "INSERT INTO platform (id, label, base_url, kind, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'openai', 1, 1)",
    )
    .run("empty-qiniu", "地址空着的七牛", "");
  fresh
    .prepare(
      "INSERT INTO platform (id, label, base_url, kind, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'openai', 1, 1)",
    )
    .run("custom-base", "用户自己改过地址的七牛", "https://mirror.example/v1");
  fresh
    .prepare(
      "INSERT INTO platform (id, label, base_url, kind, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'openai', 1, 1)",
    )
    .run("self-hosted", "自建端点的 TokenRhythm", "https://self-hosted.example/v1");
  fresh.exec("PRAGMA user_version = 3");
  // 老库还有那一列：退掉它之前先把 id 写回去（版本 4 的输入就是这个形状）。
  fresh.exec("ALTER TABLE platform ADD COLUMN quota_plugin TEXT NOT NULL DEFAULT ''");
  fresh
    .prepare(
      "UPDATE platform SET quota_plugin = 'qiniu' WHERE id = 'empty-qiniu'; " +
        "UPDATE platform SET quota_plugin = 'qiniu' WHERE id = 'custom-base'; " +
        "UPDATE platform SET quota_plugin = 'tokenrhythm-wallet' WHERE id = 'self-hosted';",
    )
    .run();
  fresh.exec("PRAGMA user_version = 3");
  closeStore();
}

check("重开不报错", bootError() === "", bootError());
{
  const columns = (store().prepare("PRAGMA table_info(platform)").all() as { name?: string }[]).map(
    (c) => c.name ?? "",
  );
  check("quota_plugin 列没了", !columns.includes("quota_plugin"), columns.join(","));

  // 地址空着的行：补上该插件的地址，这一行才认得出插件。
  const empty = openPlatformOf("empty-qiniu");
  check(
    "地址空着的行补上了插件的地址，插件按它认出来",
    empty?.baseUrl === "https://api.qnaigc.com/v1" &&
      quotaPluginForBaseUrl(String(empty?.baseUrl ?? ""))?.id === "qiniu",
    String(empty?.baseUrl),
  );
  // 用户自己填的地址：一个字都不动。
  const custom = openPlatformOf("custom-base");
  check(
    "用户改过的地址原样留着（迁移不改用户的推理地址）",
    custom?.baseUrl === "https://mirror.example/v1",
    String(custom?.baseUrl),
  );
  check(
    "地址对不上插件就落「没有额度」，不认成别的插件",
    quotaPluginForBaseUrl(String(custom?.baseUrl ?? "")) === null,
    String(quotaPluginForBaseUrl(String(custom?.baseUrl ?? ""))?.id),
  );

  // 自建端点那一行：同样不动，而且它对不上任何插件（未知额度，不是零）。
  const selfHosted = openPlatformOf("self-hosted");
  check(
    "自建端点的地址原样留着",
    selfHosted?.baseUrl === "https://self-hosted.example/v1",
    String(selfHosted?.baseUrl),
  );
  check(
    "自建端点认不出插件就是没有额度",
    quotaPluginForBaseUrl(String(selfHosted?.baseUrl ?? "")) === null,
    String(quotaPluginForBaseUrl(String(selfHosted?.baseUrl ?? ""))?.id),
  );

  // 幂等：重启一遍，什么都不要再动。
  const again = JSON.stringify(store().prepare("SELECT id, base_url FROM platform ORDER BY id").all());
  closeStore();
  check("再开一次不报错", bootError() === "", bootError());
  check(
    "重跑一遍迁移：行还是迁完的样子",
    JSON.stringify(store().prepare("SELECT id, base_url FROM platform ORDER BY id").all()) === again,
    again,
  );
}
closeStore();
fs.rmSync(QP_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 版本 4 的地址跟着部署走：自建端点不能被填成厂商地址
 * ------------------------------------------------------------------ */

section("版本 4：自建部署填自己的地址");

// 部署把 TokenRhythm 的推理地址指到自建端点（TOKENRHYTHM_INFER_BASE）。迁移
// 给「地址空着的行」补地址时，补的必须是这台自建端点，不是厂商地址 ——
// 填厂商地址等于把自建部署的流量指回真上游。
const ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-env-"));
{
  process.env.FACADE_DATA_DIR = ENV_DIR;
  process.env.TOKENRHYTHM_INFER_BASE = "https://self-hosted-tokenrhythm.example/v1";
  const fresh = store();
  fresh
    .prepare(
      "INSERT INTO platform (id, label, base_url, kind, created_at, updated_at) " +
        "VALUES (?, ?, ?, 'openai', 1, 1)",
    )
    .run("tr-empty", "地址空着的 TokenRhythm", "");
  fresh.exec("PRAGMA user_version = 3");
  fresh.exec("ALTER TABLE platform ADD COLUMN quota_plugin TEXT NOT NULL DEFAULT ''");
  fresh.prepare("UPDATE platform SET quota_plugin = 'tokenrhythm-wallet' WHERE id = 'tr-empty'").run();
  fresh.exec("PRAGMA user_version = 3");
  closeStore();

  check("重开不报错", bootError() === "", bootError());
  const row = openPlatformOf("tr-empty");
  check(
    "自建部署补的是自建地址，不是厂商地址",
    row?.baseUrl === "https://self-hosted-tokenrhythm.example/v1",
    String(row?.baseUrl),
  );
  delete process.env.TOKENRHYTHM_INFER_BASE;
}
closeStore();
fs.rmSync(ENV_DIR, { recursive: true, force: true });

/* ------------------------------------------------------------------ *
 * 厂商那几行：代码不播种，测试自己造
 * ------------------------------------------------------------------ */

section("厂商那几行：测试自己造");

// 全新库启动后厂商那几行不在表里：平台行是用户在面板上自己建的，代码这边只提供
// 适配器（那一类怎么说话、默认指哪台）。
const VENDOR_SEED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "platform-migration-vendor-"));
process.env.FACADE_DATA_DIR = VENDOR_SEED_DIR;

const VENDOR_ROWS = ["qiniu", "xinghuo", "sensenova", "intern-ai", "tokenrhythm"];
check(
  "全新库启动后厂商那几行不在表里",
  VENDOR_ROWS.every((id) => openPlatformOf(id) === null),
  VENDOR_ROWS.filter((id) => openPlatformOf(id) !== null).join(","),
);

// 方言族：目录从上游拉，建行的时候不预填。代码里没有第二份目录。
const DIALECT_ROWS = ["qiniu", "tokenrhythm", "sensenova", "intern-ai"];
for (const id of DIALECT_ROWS) insertVendorPlatform(id, id);
check(
  "造出来的四行厂商平台在表里",
  DIALECT_ROWS.every((id) => openPlatformOf(id) !== null),
  DIALECT_ROWS.filter((id) => openPlatformOf(id) === null).join(","),
);
for (const id of DIALECT_ROWS) {
  const ids = openPlatformOf(id)?.models.items ?? [];
  check(`${id}：行里的目录是空的`, ids.length === 0, JSON.stringify(ids));
  check(
    `${id}：方言族（目录从上游拉）`,
    platformCategoryOfKind(openPlatformOf(id)?.kind ?? "") === "dialect",
    openPlatformOf(id)?.kind ?? "",
  );
}

closeStore();
fs.rmSync(VENDOR_SEED_DIR, { recursive: true, force: true });
/* ------------------------------------------------------------------ *
 * 结果
 * ------------------------------------------------------------------ */

finish();
