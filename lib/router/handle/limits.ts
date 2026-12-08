// lib/router/handle/limits.ts — unknown models, output budgets and empty answers

import type { Json } from "../../core/json.ts";
import type { UpstreamContext } from "../upstreams/index.ts";
import { markTerminalError } from "../../upstream/forward/index.ts";
import Koa from "koa";
/**
 * 「没有这个模型」：根路由只服务面板里发布出来的模型。
 *
 * 只有模型真的没发布（或者没有启用的目标）才这样答。发布过、只是目标平台
 * 现在接不了的那种，答的是「哪个上游、什么状态」—— 客户端拿到「没有这个
 * 模型」会去改模型名，而模型名是对的。
 */
function unknownModel(ctx: Koa.Context, wanted: string): void {
  markTerminalError(ctx);
  ctx.status = 404;
  ctx.body = {
    error: { type: "invalid_request_error", message: `unknown model "${wanted}"` },
    hint: "根路由只服务面板里发布出来的模型。在面板里配置并保存后生效。",
  };
}
/**
 * 上游把输出全放在了思考里。
 *
 * `completion_tokens` 含思考，`reasoning_tokens` 是其中思考的部分：两者相减
 * 才是正文。相减接近 0 说明这条答复只有思考、没有正文 —— 状态仍是 200，我们
 * 记成功，客户端拿到的却是空内容（magic-context 的 empty_completion 就是它）。
 *
 * 两个都是 0 表示上游没给 usage，不是空答复。
 *
 * 两条分支：正文几乎没有（<=5），以及思考吃掉大量预算、正文只剩一点
 * （思考 >= 2000 且正文 <= 100）。单看「正文很小」分不开正常短答复和空答复，
 * 所以先决条件是「思考真的在吃输出」：思考为 0（没有思考可吃）或者思考不比
 * 正文多，都不是「输出全在思考里」。少了这个先决条件，5 个 token 的正常短
 * 答复（completion=5 reasoning=0）会被当成空答复误报。
 */
export function isAllThinking(usage?: {
  completionTokens?: number;
  reasoningTokens?: number;
}): boolean {
  const completion = usage?.completionTokens ?? 0;
  // 上游没给 usage：不是空答复，不判。
  if (completion <= 0) return false;
  const reasoning = usage?.reasoningTokens ?? 0;
  const visible = completion - reasoning;
  // 先决条件：思考在吃输出。没有思考（0）说明这条答复没有思考段，短答复
  // 也归在这里；思考不比正文多，说明正文才是主体。
  if (!(reasoning > 0 && reasoning > visible)) return false;
  // 一、正文几乎没有。
  if (visible <= 5) return true;
  // 二、思考吃了大量预算，正文只剩一点。短答复（思考也少）走不到这里，
  // 所以不会把正常的短回答算进来。
  return reasoning >= 2000 && visible <= 100;
}

/**
 * 这次请求真正生效的输出上限。
 *
 * 模拟客户端的上游不用客户端传的值（见 UpstreamContext.upstreamMaxTokens）：
 * Qoder 固定发它自己客户端的 32000，客户端要多少都没用。所以先看真正发
 * 出去的那个数，客户端请求体里的那个只是备选。
 */
export function effectiveMaxTokens(
  uctx: Pick<UpstreamContext, "upstreamMaxTokens">,
  body: Json,
): number | "未指定" {
  let fromBody: number | "未指定" = "未指定";
  if (typeof body.max_tokens === "number") {
    fromBody = body.max_tokens;
  } else if (typeof body.max_completion_tokens === "number") {
    fromBody = body.max_completion_tokens;
  }
  return uctx.upstreamMaxTokens ?? fromBody;
}

/**
 * 上限用掉了多少：思考把预算吃满时这里就是 100%。
 *
 * 上限不是数字就不知道：写 `?`，不猜。
 */
export function budgetUsed(completion: number, budget: number | "未指定"): string {
  if (typeof budget !== "number" || budget <= 0) return "?";
  return `${Math.round((completion / budget) * 100)}%`;
}

/** 空答复的诊断片段：只写结构，不写任何正文 */
export function emptyAnswerDetail(uctx: UpstreamContext, client: string): string {
  const finish = uctx.lastFinish;
  const counts = finish
    ? `片段=正文${finish.content}/思考${finish.thinking}/工具${finish.tool}`
    : "片段=未给";
  return `结束原因=${finish?.reason ?? "未给"} ${counts} client=${client}`;
}
export { unknownModel };
