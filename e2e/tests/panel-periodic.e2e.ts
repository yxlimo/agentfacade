// tests/panel-periodic.e2e.ts — periodic 五步里能在面板黑盒断言的步。
//
// 五步的账（TS lib/runtime/periodic.ts 的 runOnce 顺序，Go 面对应在
// go/cmd/server/main.go 的 quota sweeper + admin 包）：
//
//   1. 令牌快到期就换（kind.refresh）           —— 黑盒不可达，由 admin 包单测钉（periodic_test）
//   2. 今天没签到就签到（benefits.runOnce）      —— 本套件 harness 关着（见下「签到自动」）
//   3. 各平台自己的定时活（只有 ZCode 领取）      —— 黑盒不可达，由 admin 包单测钉（periodic_test）
//   4. 扫余额（snapshot 步的 quota 探测）         —— 插件侧由 plugins/*/test 钉
//   5. 读一次状态（健康快照）                      —— 插件侧由 plugins/*/test 钉
//   6. 清过期的冷却行                             —— 面板上没有对应行，不在本文件断言
//
// 为什么第 1、3 步不在这里硬造 UI 断言：这两步的产物是网关进程内的令牌与
// 领取结论，面板没有为它们留行——造一条「应该出现」的假行只会把断言写成
// 对不存在 UI 的猜测。它们的钉子在 admin 包单测（periodic_test）：直接调
// 后台一轮、断言令牌被换/额度被领，那里才看得到进程内的结论。
//
// 签到自动（第 2 步）在本 harness 里同样不可达，但原因不同：e2e.config.ts
// 给网关的 env 写死了 PERIODIC_ENABLED=false（「自测不碰任何平台：定时任务
// 一律不跑」），所以自动步在这一轮里根本不会触发——断「等自动步触发后面板
// 显示已签到」等到超时也等不到，且那红是 harness 配置造成的、不是产品行为
// 的证据。故本文件不写签到自动的 UI 等待断言；签到页的可见面（手动「立即
// 签到」跑完显示已签到、摘要三态）不在此处重复，插件侧由 plugins/*/test 钉。
// 第 2 步的自动触发由 admin 包单测钉
// （periodic_test 调后台一轮断言签到结论落进 lastRun）。将来若 harness
// 打开 PERIODIC_ENABLED，这条注释要改成真的自动等待断言（等轮询上限后
// 签到行显示「今日已签到」），不要默默把它当已覆盖。
//
// 本文件真正落地的黑盒断言只有「推理直通」一条：kind=responses 的平台经
// POST /v1/responses 推理，body 的 model 是用户填的发布名，网关按发布名
// 的目标转发到平台行地址的假上游，回包带假上游标记。钉的是 a423140c 的
// 直通修复落地后、kind=responses 不再被当成别的方言打错路径。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import {
  BASE,
  addAccount,
  adminRpc,
  ACCOUNT_KEY,
  dropPlatform,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { startEphemeralUpstream } from './panel-upstream.ts';
import type { UpstreamHit } from './panel-upstream.ts';
import type { ServerResponse } from 'node:http';

const PLATFORM = 'e2e-periodic-responses';
const MODEL_ID = 'e2e-periodic-published';
const UPSTREAM_MODEL = 'e2e-periodic-upstream-model';
/** 假上游回包里的标记：出现它就证明请求真的到了假上游、答复真的回来了。 */
const REPLY_MARKER = 'e2e-periodic-reply-marker';

/**
 * 只答 POST /v1/responses 的假上游：回 Responses 形状的完成答复，正文带
 * REPLY_MARKER。收下来的请求由 `startEphemeralUpstream` 记着：断言要看上游收到
 * 的是不是目标模型名、带的是不是账号上那把 key —— 光看网关回包证明不了请求
 * 走到哪儿。
 */
function answerResponses(hit: UpstreamHit, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'resp_e2e_periodic',
      object: 'response',
      status: 'completed',
      model: hit.model,
      output: [
        {
          type: 'message',
          id: 'msg_e2e_periodic',
          role: 'assistant',
          content: [{ type: 'output_text', text: REPLY_MARKER }],
        },
      ],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    }),
  );
}

/**
 * 推理直通：kind=responses 平台 + 发布名指向它 → POST /v1/responses
 * （model=发布名）回 200 且含假上游回包标记；上游收到的一次请求路径以
 * /responses 结尾、模型名是目标名、带的是账号 key。
 */
test('推理直通：kind=responses 平台经 /v1/responses 拿到假上游回包标记', async ({ app }) => {
  const upstream = await startEphemeralUpstream(answerResponses);
  let saved = false;
  try {
    await seedPlatform({
      id: PLATFORM,
      label: 'E2E periodic responses 站',
      kind: 'responses',
      baseUrl: `${upstream.base}/v1`,
    });
    const account = await addAccount(PLATFORM, 'periodic 直通探针');
    await setAccountKey(account, ACCOUNT_KEY);
    await adminRpc('SavePublishedModel', {
      model: {
        id: MODEL_ID,
        displayName: 'E2E periodic 发布',
        enabled: true,
        published: true,
        strategy: 'single',
        targets: [
          {
            groupName: PLATFORM,
            upstreamModel: UPSTREAM_MODEL,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });
    saved = true;
    await app.open();

    const answer = await fetch(`${BASE}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_ID,
        input: 'say ok',
      }),
    });
    const text = await answer.text();
    expect(answer.status).toBe(200);
    expect(text).toContain(REPLY_MARKER);

    const calls = upstream.hits.filter((entry) => entry.path.endsWith('/responses'));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(UPSTREAM_MODEL);
    expect(calls[0]?.authorization).toContain(ACCOUNT_KEY);
  } finally {
    if (saved) {
      await adminRpc('DeletePublishedModel', { id: MODEL_ID }).catch(() => {});
    }
    await upstream.close();
    await dropPlatform(PLATFORM).catch(() => {});
  }
});
