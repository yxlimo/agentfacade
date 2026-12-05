// test/shared/declaring-first-probe.ts — 一个「先求值声明文件」的进程探针。
//
//   node --experimental-strip-types test/shared/declaring-first-probe.ts <声明文件>
//
// 为什么要单独开一个进程：爆不爆取决于**谁先被求值**。同一个进程里先 import
// 组合根就再也复现不出来了。这个顺序（先声明文件、后组合根）是实测炸过的三种
// 之一 —— zcode 的 kind、sensenova 的登录链、tokenrhythm 的登录链都是这样
// 撞上「读一个还没初始化的常量」。
//
// 输出最后一行是 JSON：{ ok, kinds, logins, plugins }，读不到就 ok=false 并带原因。

const target = process.argv[2];
if (!target) {
  console.log(JSON.stringify({ ok: false, why: "缺少声明文件参数" }));
  process.exit(2);
}

try {
  await import(new URL(target, import.meta.url).href);
  await import("../../lib/runtime/platform-modules.ts");
  const { allKinds } = await import("../../lib/upstream/provider-kinds.ts");
  const { loginKinds } = await import("../../lib/account/login-flow.ts");
  const { allQuotaPlugins } = await import("../../lib/core/quota-plugin-registry.ts");
  console.log(
    JSON.stringify({
      ok: true,
      kinds: allKinds().map((kind) => kind.kind),
      logins: loginKinds(),
      plugins: allQuotaPlugins().map((plugin) => plugin.id),
    }),
  );
} catch (e) {
  console.log(JSON.stringify({ ok: false, why: `${(e as Error)?.name ?? "Error"}: ${(e as Error)?.message ?? e}` }));
  process.exit(1);
}

const { closeStore } = await import("../../lib/store/index.ts");
closeStore();
