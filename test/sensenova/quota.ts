// test/sensenova/quota.ts — SenseNova 的额度：池子的分类、扣减顺序、窗口的算法。
//
//   node --experimental-strip-types test/sensenova/quota.ts
//
// 离线：用的数据是编出来的，不碰真账号，也不发任何请求。

import "../shared/data-dir-setup.ts";
import {
  classifyPoolType,
  deductionOrder,
  modelIdsOf,
  nextUsableStep,
  parsePoolUsage,
  poolEmpty,
  poolForModel,
  poolPaused,
  rollingRemaining,
  summarize,
  totalRemaining,
} from "../../lib/sensenova/quota.ts";
import { check, finish } from "../shared/harness.ts";

/** 一份编出来的额度回答，形状跟平台给的一样。 */
const USAGE_BODY = {
  plan: { id: "free", name: "Free Plan", type: "TOKEN_PLAN_PLAN_TYPE_FREE" },
  pools: [
    {
      id: "pool_general",
      name: "通用积分池",
      model_ids: ["deepseek-v4-flash", "sensenova-6.8-flash-lite"],
      window_5h: { limit: "60000", used: "1000", remaining: "59000", reset_at: "1792655487" },
      window_7d: { limit: "600000", used: "10000", remaining: "590000", reset_at: "1793163087" },
      grant_balance: "5000",
      nearest_grant_expiry: "1794567600",
      nearest_grant_expiring_balance: "1200",
      pool_type: "default",
    },
    {
      id: "pool_lite",
      name: "Flash-Lite积分池",
      model_ids: ["sensenova-6.8-flash-lite"],
      window_5h: { limit: "60000", used: "0", remaining: "60000", reset_at: "1792655487" },
      window_7d: { limit: "600000", used: "0", remaining: "600000", reset_at: "1793163087" },
      grant_balance: "0",
      nearest_grant_expiry: "0",
      nearest_grant_expiring_balance: "0",
      pool_type: "dedicated",
    },
  ],
};

console.log("");
console.log("额度回答的读法");

const usage = parsePoolUsage(USAGE_BODY);
check("套餐的字段都在", usage.plan.id === "free" && usage.plan.type === "TOKEN_PLAN_PLAN_TYPE_FREE");
check("两个池子都读到了", usage.pools.length === 2, String(usage.pools.length));

const general = usage.pools[0]!;
const lite = usage.pools[1]!;

check("通用池认得出来", general.kind === "general", general.kind);
check("专属池认得出来", lite.kind === "dedicated", lite.kind);
check("原始的 pool_type 留着", general.poolType === "default" && lite.poolType === "dedicated");
check("池子的名字是接口给的", general.name === "通用积分池", general.name);
check("模型清单是数组", Array.isArray(general.modelIds) && general.modelIds.length === 2);
check("窗口的数字是数字", general.window5h.limit === 60000 && general.window5h.used === 1000);
check("窗口的重置时刻是 unix 秒", general.window5h.resetAt === 1792655487);
check("活动积分的余额读成了数字", general.grantBalance === 5000, String(general.grantBalance));
check("最近到期的余额读成了数字", general.nearestGrantExpiringBalance === 1200);

check("没见过的 pool_type 不乱猜", classifyPoolType("whatever") === "other");
check("空的回答不炸", parsePoolUsage(null).pools.length === 0);
check("没有池子的字段不炸", parsePoolUsage({ pools: [{}] }).pools[0]!.kind === "other");

console.log("");
console.log("还剩多少");

check("周期积分取两个窗口里小的那个", rollingRemaining(general) === 59000, String(rollingRemaining(general)));
check("总余额是周期加活动", totalRemaining(general) === 64000, String(totalRemaining(general)));
check("5 小时窗口见底了池子就停", !poolPaused(general));
check("周期和活动都没了才算空", !poolEmpty(general));
const spent = {
  ...lite,
  window5h: { ...lite.window5h, remaining: 0 },
  window7d: { ...lite.window7d, remaining: 0 },
};
check("什么都没有的池子是空的", poolEmpty(spent) === true);
check("只有活动积分的池子不算空", poolEmpty({ ...spent, grantBalance: 10 }) === false);

console.log("");
console.log("扣减顺序");

const order = deductionOrder(usage.pools, "sensenova-6.8-flash-lite");
check("Flash-lite 先扣专属池", order[0]?.pool.id === "pool_lite", order[0]?.pool.id);
check("专属池先扣的是周期积分", order[0]?.credit === "rolling");
check("然后是通用池的周期积分", order[1]?.pool.id === "pool_general" && order[1]?.credit === "rolling");
check("最后是通用池的活动积分", order[2]?.pool.id === "pool_general" && order[2]?.credit === "grant");
check("Flash-lite 一共三步", order.length === 3, String(order.length));

const other = deductionOrder(usage.pools, "deepseek-v4-flash");
check("其他模型只走通用池", other.length === 2, String(other.length));
check("其他模型先扣周期", other[0]?.pool.id === "pool_general" && other[0]?.credit === "rolling");
check("其他模型再扣活动积分", other[1]?.credit === "grant");
check("不归积分池管的模型没有顺序", deductionOrder(usage.pools, "some-other-model").length === 0);

check("模型落在哪个池子看出来了", poolForModel(usage.pools, "sensenova-6.8-flash-lite")?.id === "pool_lite");
check("普通模型落在通用池", poolForModel(usage.pools, "deepseek-v4-flash")?.id === "pool_general");
check("不在套餐里的模型没有池子", poolForModel(usage.pools, "nope") === null);

check("第一个还扣得动的池子是对的", nextUsableStep(order)?.pool.id === "pool_lite");
const paused = [
  { ...lite, window5h: { ...lite.window5h, remaining: 0 } },
  general,
];
const pausedOrder = deductionOrder(paused, "sensenova-6.8-flash-lite");
check("专属池停了就换下一个", nextUsableStep(pausedOrder)?.pool.id === "pool_general");
check("顺序本身没变", pausedOrder[0]?.pool.id === "pool_lite");

console.log("");
console.log("摘要");

const summary = summarize(usage);
check("摘要有两条", summary.length === 2);
check("摘要里带着池子的种类", summary[0]?.kind === "general" && summary[1]?.kind === "dedicated");
check("摘要里带着模型数", summary[1]?.models === 1, String(summary[1]?.models));
check("摘要里的余额是对的", summary[0]?.totalRemaining === 64000);

console.log("");
console.log("模型清单");

check("池子里的模型去重了", modelIdsOf(usage.pools).length === 2, String(modelIdsOf(usage.pools).length));

finish();
