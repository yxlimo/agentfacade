// test/router/upstreams/workbuddy.ts — WorkBuddy 适配器的输出预算。
//
//   node --experimental-strip-types test/router/upstreams/workbuddy.ts
//
// 离线：不起上游，只看适配器在发请求之前把上限记到哪里。

import fs from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { check, finish } from "../../shared/harness.ts";

// 网关的模块加载时就会开库，所以先给它一个自己的数据目录。
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "workbuddy-budget-"));

const { toWorkBuddy } = await import("../../../lib/router/upstreams/workbuddy.ts");

import type { UpstreamContext } from "../../../lib/router/upstreams/policy.ts";

// emptyAnswerDetail 只读 lastFinish：UpstreamContext 的其余格在这里填占位。
const uctxWith = (lastFinish?: UpstreamContext["lastFinish"]): UpstreamContext => ({
  logRoute: false,
  forwardedHeaders: {},
  profile: {},
  lastFinish,
});

// The adapter must take the output budget from the profile's catalogue hook.
// A hardcoded default would silently override the registry's per-model budget.
{
  let catalogCalls = 0;
  const ctx: UpstreamContext = {
    ...uctxWith(),
    profile: {
      catalogMaxOutput: () => {
        catalogCalls++;
        return 12345;
      },
    },
  };
  const out = { res: new EventEmitter() } as any;
  try {
    await toWorkBuddy({
      uctx: ctx,
      body: { model: "wb-model", messages: [{ role: "user", content: "hi" }] },
      route: { platform: "workbuddy-cn", model: "wb-model" } as any,
      dialect: "openai",
      stream: false,
      ctx: out,
    });
  } catch {
    // offline ctx has no account; the limit is recorded before the upstream call
  }
  check(
    "目录里的输出预算进了上游请求",
    catalogCalls === 1 && ctx.upstreamMaxTokens === 12345,
    `${catalogCalls} calls / upstreamMaxTokens=${ctx.upstreamMaxTokens}`,
  );
}

finish();
