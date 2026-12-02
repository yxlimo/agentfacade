// test/router/empty-answer.ts — 「输出全在思考里」的判据。
//
//   node --experimental-strip-types test/router/empty-answer.ts
//
// 上游答 200、completion 含思考，减掉思考后没有正文，就是这条判据要抓的。
// 用纯函数测，不起假上游、不碰数据库。

import fs from "node:fs";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import type Koa from "koa";
import { check, finish, section } from "../shared/harness.ts";

// 网关的模块加载时就会开库，所以先给它一个自己的数据目录。
process.env.FACADE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-empty-answer-"));

const { isAllThinking, effectiveMaxTokens, budgetUsed, emptyAnswerDetail } = await import("../../lib/router/handle.ts");
const { deliverOpenAIStream } = await import("../../lib/router/deliver.ts");

import type { UpstreamContext } from "../../lib/router/upstreams/policy.ts";
// emptyAnswerDetail 只读 lastFinish：UpstreamContext 的其余格在这里填占位，
// 每条用例只换 lastFinish。
const uctxWith = (lastFinish?: UpstreamContext["lastFinish"]): UpstreamContext => ({
  logRoute: false,
  forwardedHeaders: {},
  profile: {},
  lastFinish,
});

// 正文 = 0。原来的 30684 差出来是 6，落在判据（<=5）之外，所以改掉的是
// 这组数，不是判据：判据来自实测（100/1063 次的差值 <= 5）。
check("思考吃满：正文为 0", isAllThinking({ completionTokens: 30690, reasoningTokens: 30690 }));
check("思考一部分：正文还在", !isAllThinking({ completionTokens: 100, reasoningTokens: 50 }));
check("没有思考：正文正常", !isAllThinking({ completionTokens: 100, reasoningTokens: 0 }));
check("没有 usage：不判", !isAllThinking({ completionTokens: 0, reasoningTokens: 0 }));
check("没有 usage 对象：不判", !isAllThinking(undefined));
check("只有思考没有完成数：不判", !isAllThinking({ completionTokens: 0, reasoningTokens: 300 }));

// 第二条分支：思考吃满预算、正文只剩一点。实测里有 completion=30690 /
// reasoning=30684（正文 6），只靠 <=5 的判据会漏掉它。
check("思考吃满、正文只剩 6", isAllThinking({ completionTokens: 30690, reasoningTokens: 30684 }));
// 思考很多但正文还有 200：不是空答复。
check("思考很多但正文有用", !isAllThinking({ completionTokens: 5000, reasoningTokens: 3000 }));
// 正常短答复：思考也少，两条分支都走不到。
check("短答复、思考也少", !isAllThinking({ completionTokens: 18, reasoningTokens: 6 }));

// 短答复误报：正文就那么长，思考一个也没有 —— 这不是「输出全在思考里」。
check("短答复、没有思考", !isAllThinking({ completionTokens: 5, reasoningTokens: 0 }));
check("更短的答复、没有思考", !isAllThinking({ completionTokens: 3, reasoningTokens: 0 }));
// 有思考 token，但思考没比正文多：正文才是主体。
check("有思考但没比正文多", !isAllThinking({ completionTokens: 6, reasoningTokens: 1 }));
// 思考占了绝对多数、正文只剩一点：仍然判成「输出全在思考里」。
check("思考占绝大多数、正文剩 5", isAllThinking({ completionTokens: 300, reasoningTokens: 295 }));
check("思考占绝大多数、正文剩 2", isAllThinking({ completionTokens: 4000, reasoningTokens: 3998 }));

// 生效的上限：模拟客户端的上游用它自己发的那个数，不是客户端要的那个。
// Qoder 固定发 32000，客户端传 4096 也没用（见 lib/qoder/models.ts）。
check(
  "Qoder 用发出去的上限，不是客户端要的",
  effectiveMaxTokens({ upstreamMaxTokens: 32000 }, { max_tokens: 4096 }) === 32000,
);
check(
  "没有上游上限时退回客户端的",
  effectiveMaxTokens({}, { max_tokens: 4096 }) === 4096,
);
check(
  "客户端用 max_completion_tokens 也认",
  effectiveMaxTokens({}, { max_completion_tokens: 128 }) === 128,
);
check("两边都没有：未指定", effectiveMaxTokens({}, {}) === "未指定");

// 用掉了多少：思考吃满预算时是 100%。
check("用掉 100%", budgetUsed(32000, 32000) === "100%");
check("用掉 96%", budgetUsed(30690, 32000) === "96%");
check("上限不是数字：不知道", budgetUsed(100, "未指定") === "?");

/* ------------------------------------------------------------------ *
 * 上游答 200 但没正文：结束原因与片段结构
 * ------------------------------------------------------------------ */

class FakeRes extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  setHeader(): void {}
  flushHeaders(): void {}
  write(_chunk: string, cb?: (err?: Error | null) => void): boolean {
    cb?.();
    return true;
  }
  end(): void {
    this.writableEnded = true;
  }
}

function fakeCtx(): Koa.Context {
  return { res: new FakeRes(), status: 200, respond: true, set(): void {} } as unknown as Koa.Context;
}

/** 假上游：只有结构，没有正文、思考或工具参数的内容 */
function fakeStream(frames: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
      controller.close();
    },
  });
}

async function finishOf(frames: unknown[]): Promise<{ reason?: string; content?: number; thinking?: number; tool?: number }> {
  const got: { reason?: string; content?: number; thinking?: number; tool?: number } = {};
  await deliverOpenAIStream(
    fakeCtx(),
    fakeStream(frames),
    "openai",
    "fake-model",
    (finish) => Object.assign(got, finish),
  );
  return got;
}

section("上游空答复：结束原因与片段结构");

const reasoningStop = await finishOf([
  { choices: [{ delta: { reasoning_content: "x" }, finish_reason: null }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
]);
const stopDetail = emptyAnswerDetail(
  uctxWith({ reason: reasoningStop.reason!, content: reasoningStop.content!, thinking: reasoningStop.thinking!, tool: reasoningStop.tool! }),
  "pi",
);
check("stop 的结束原因写进日志", stopDetail.includes("结束原因=stop"), stopDetail);
check("正文0/思考1/工具0 写进日志", stopDetail.includes("片段=正文0/思考1/工具0"), stopDetail);
console.log(`  log  [UPSTREAM] fake-model 答 200 但没有正文（${stopDetail}）`);

const lengthFinish = await finishOf([
  { choices: [{ delta: { reasoning_content: "x" }, finish_reason: null }] },
  { choices: [{ delta: { reasoning_content: "y" }, finish_reason: "length" }] },
]);
const lengthDetail = emptyAnswerDetail(
  uctxWith({ reason: lengthFinish.reason!, content: lengthFinish.content!, thinking: lengthFinish.thinking!, tool: lengthFinish.tool! }),
  "pi",
);
check("length 单独可辨", lengthDetail.includes("结束原因=length"), lengthDetail);
check("length 的思考片段数是 2", lengthDetail.includes("片段=正文0/思考2/工具0"), lengthDetail);

// 没给 usage：isAllThinking 仍然不判，日志字段也只是「未给」，不拿 0 冒充事实。
const noUsage = { completionTokens: 0, reasoningTokens: 0 };
check("没给 usage：不判", !isAllThinking(noUsage));
const noFinishDetail = emptyAnswerDetail(uctxWith(), "pi");
check("没给结束原因：未给", noFinishDetail.includes("结束原因=未给"), noFinishDetail);
check("没给片段：未给", noFinishDetail.includes("片段=未给"), noFinishDetail);

// The adapter must take the output budget from the profile's catalogue hook.
// A hardcoded default would silently override the registry's per-model budget.
{
  const { toWorkBuddy } = await import("../../lib/router/upstreams/workbuddy.ts");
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
    await toWorkBuddy(
      ctx,
      { model: "wb-model", messages: [{ role: "user", content: "hi" }] },
      { platform: "workbuddy-cn", model: "wb-model" } as any,
      "openai",
      false,
      out,
    );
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
