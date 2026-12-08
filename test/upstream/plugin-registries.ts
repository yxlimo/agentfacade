// test/upstream/plugin-registries.ts — the extension-point tables and the ledger.
//
//   node --experimental-strip-types test/upstream/plugin-registries.ts
//
// Offline: no database, no upstream. What this file pins: apply() fills the
// tables and the ledger records it; the same key twice throws; a key that is
// not the plugin's own throws; a plugin whose apply() throws is withdrawn whole
// and scored failed while the others keep registering; disposePlugin() undoes
// every registration, and the readers and pluginStatus() see it.

// 第一个 static import：数据目录先指到临时目录（仓库里每个用例的规矩，见 data-dir-setup.ts）。
import "../shared/data-dir-setup.ts";
import { check, equal, section, finish } from "../shared/harness.ts";

const {
  applyPlugin,
  disposePlugin,
  forwardOf,
  healthOf,
  credentialOf,
  catalogRefreshOf,
  startupEntries,
  periodicJobs,
  pluginStatus,
  pluginStatuses,
} = await import("../../lib/upstream/plugin-registries.ts");
const { loginFlowOf, unregisterLoginFlow } = await import("../../lib/account/login-flow.ts");
const { kindOf, unregisterKind } = await import("../../lib/upstream/provider-kinds.ts");
const { captureLog } = await import("../shared/log-capture.ts");

/** 一个最小的登录链，只为让登记表里有东西。 */
function stubFlow(kind: string) {
  return {
    kind,
    flow: {
      method: "device" as const,
      label: "test",
      begin: async () => ({
        method: "device" as const,
        authorizationUrl: "",
        userCode: "",
        expiresAtMs: 0,
        message: "",
        state: {},
      }),
      commit: () => "test-credential",
    },
  };
}

section("apply 登记：一张扩展点一张表");

let forwardCalls = 0;
applyPlugin({
  id: "reg-alpha",
  kind: { kind: "reg-alpha-kind" } as never,
  apply(ctx) {
    ctx.login(stubFlow("reg-alpha-kind"));
    ctx.forward(async () => {
      forwardCalls++;
    });
    ctx.health({
      refresh: async () => {},
      settle: () => {},
    });
    ctx.credential({
      test: async () => ({ ok: true, message: "" }),
      refresh: async () => ({ ok: true, message: "", generation: 1 }),
    });
    ctx.startup({
      ensure: async () => "logged-in",
      describe: () => "",
    });
    ctx.catalogRefresh(async () => {});
    ctx.job({ id: "reg-alpha-job", intervalMs: 0, run: async () => {} });
  },
});

check("ctx.forward 登记进转发表，读得回来", typeof forwardOf("reg-alpha-kind") === "function");
check("ctx.health 登记进健康表", typeof healthOf("reg-alpha-kind") === "object" && healthOf("reg-alpha-kind") !== null);
check("ctx.credential 登记进凭据表", typeof credentialOf("reg-alpha-kind") === "object" && credentialOf("reg-alpha-kind") !== null);
check("ctx.catalogRefresh 登记进目录刷新表", typeof catalogRefreshOf("reg-alpha-kind") === "function");
check("ctx.startup 登记进启动表，键是 kind", startupEntries().some((e) => e.key === "reg-alpha-kind"));
check("ctx.job 登记进定时表，键是 job 自己的 id", periodicJobs().some((j) => j.id === "reg-alpha-job"));
check("ctx.login 经老登记表生效", loginFlowOf("reg-alpha-kind") !== null);
check(
  "pluginStatus 由登记表现算：登记过的都在 registered 里",
  ["kind", "login", "forward", "catalogRefresh", "health", "credential", "startup", "job"].every((c) =>
    pluginStatus("reg-alpha").registered.includes(c as never),
  ),
  JSON.stringify(pluginStatus("reg-alpha")),
);
equal("没有登记的扩展点在 missing 里（configGroups 与 quota 都没带）", pluginStatus("reg-alpha").missing, ["configGroups", "quota"]);
equal("state 是 active，why 是空串", [pluginStatus("reg-alpha").state, pluginStatus("reg-alpha").why], ["active", ""]);

section("同一把钥匙两次登记直接抛");

let dupThrew = "";
applyPlugin({
  id: "reg-dup",
  kind: { kind: "reg-alpha-kind" } as never,
  apply(ctx) {
    ctx.forward(async () => {});
  },
});
dupThrew = pluginStatus("reg-dup").why;
check("重复登记同一 kind 的 forward 抛错，插件被记为 failed", pluginStatus("reg-dup").state === "failed" && dupThrew.includes("登记了两次"), dupThrew);
// 抛错的那家被撤回了：转发表里还是原来那一家。
check("撤回失败的那家之后，表里仍是先来的那一家", typeof forwardOf("reg-alpha-kind") === "function");
// 状态按登记表算：forward 那一格的钥匙（kind）被先来的那家占着，所以表里仍是
// 「登记过的」—— 这家失败插件自己什么都没登记上，但表是全局钥匙的账。
check("失败插件的 missing 不含 forward（那格在表里，属于先来的那家）", !pluginStatus("reg-dup").missing.includes("forward"), JSON.stringify(pluginStatus("reg-dup")));

section("钥匙对不上直接抛");

applyPlugin({
  id: "reg-mismatch",
  apply(ctx) {
    ctx.login(stubFlow("somebody-elses-kind"));
  },
});
check(
  "登录链声明别的 kind：抛错并记为 failed",
  pluginStatus("reg-mismatch").state === "failed" && pluginStatus("reg-mismatch").why.includes("somebody-elses-kind"),
  pluginStatus("reg-mismatch").why,
);

section("apply 抛错：撤回这一家，别家照跑");

let disposeRan = 0;
applyPlugin({
  id: "reg-explodes",
  kind: { kind: "reg-explodes-kind" } as never,
  apply(ctx) {
    ctx.forward(async () => {});
    ctx.onDispose(() => {
      disposeRan++;
    });
    throw new Error("boom");
  },
});
const exploded = pluginStatus("reg-explodes");
check("抛错不向上传播：插件记为 failed，why 是原话", exploded.state === "failed" && exploded.why === "boom", exploded.why);
equal("账本被撤回：转发表里没有它", forwardOf("reg-explodes-kind"), undefined);
check("kind 也被撤回：kindOf 查不到", kindOf("reg-explodes-kind") === null);
check("onDispose 也跑了", disposeRan === 1, String(disposeRan));

section("disposePlugin：撤回之后表就空了");

applyPlugin({
  id: "reg-doomed",
  kind: { kind: "reg-doomed-kind" } as never,
  apply(ctx) {
    ctx.login(stubFlow("reg-doomed-kind"));
    ctx.forward(async () => {});
    ctx.job({ id: "reg-doomed-job", intervalMs: 0, run: async () => {} });
  },
});
check("撤回之前都在", forwardOf("reg-doomed-kind") !== undefined && loginFlowOf("reg-doomed-kind") !== null);
const captured = captureLog({ methods: ["error"] });
disposePlugin("reg-doomed");
captured.restore();
equal("撤回之后转发表里没有它", forwardOf("reg-doomed-kind"), undefined);
check("撤回之后登录链也没了", loginFlowOf("reg-doomed-kind") === null);
check("撤回之后定时表里没有它的活", !periodicJobs().some((j) => j.id === "reg-doomed-job"));
equal("撤回之后 pluginStatus 全空", pluginStatus("reg-doomed").registered, []);
check("撤回之后 missing 含 forward", pluginStatus("reg-doomed").missing.includes("forward"));
check("撤回不存在的一家：不炸", throws(() => disposePlugin("reg-nobody")) === false);

section("pluginStatuses：全体一起读");

const statuses = pluginStatuses();
check("pluginStatuses 覆盖登记过的每一家", statuses.some((s) => s.id === "reg-alpha"), JSON.stringify(statuses.map((s) => s.id)));

/* ------------------------------------------------------------------ *
 * 收尾：把本文件登记的 kind 撤掉，别污染同进程的其它用例
 * ------------------------------------------------------------------ */
for (const k of ["reg-alpha-kind"]) unregisterLoginFlow(k);
unregisterKind("reg-alpha-kind");
unregisterKind("reg-doomed-kind");
disposePlugin("reg-alpha");
finish();

function throws(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}
