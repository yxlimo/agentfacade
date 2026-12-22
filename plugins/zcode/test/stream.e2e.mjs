import assert from "node:assert/strict";
import { test } from "node:test";
import { withPlugin } from "./harness.mjs";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const D1 = "开场白，";
const D2 =
  '::code-comment{file="a.ts" start="1" end="2" title="尾巴" body="正文"';
const D3 = "} 收尾";
const REWRITTEN =
  "> **尾巴**\n>\n> 正文\n>\n> `a.ts:1-2` 收尾";

const fStart = (id = "m") =>
  JSON.stringify({
    type: "message_start",
    message: { id, model: "glm-5.3" },
  });
const fBlock = (i = 0, type = "text", extra = {}) =>
  JSON.stringify({
    type: "content_block_start",
    index: i,
    content_block: { type, ...extra },
  });
const fText = (text, i = 0) =>
  JSON.stringify({
    type: "content_block_delta",
    index: i,
    delta: { type: "text_delta", text },
  });
const fStop = (i = 0) =>
  JSON.stringify({ type: "content_block_stop", index: i });
const fMsgDelta = (stop = "end_turn", usage = { input_tokens: 1, output_tokens: 1 }) =>
  JSON.stringify({
    type: "message_delta",
    delta: { stop_reason: stop },
    usage,
  });
const fMsgStop = () => JSON.stringify({ type: "message_stop" });

function sse(frames) {
  return frames.map((f) => `data: ${f}\n\n`).join("");
}

const kinds = (events) => events.map((e) => e.Kind);
const textOf = (events) =>
  events.filter((e) => e.Kind === 1).map((e) => e.Text);

test("forwardStream：code-comment 尾巴的 flush-held 六种收尾帧", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    // a: content_block_stop 先出 held 尾巴，随后正常 Stop/Usage。
    const a = await session.callStream(
      { model: "GLM-5.3", accountId: "a" },
      sse([
        fStart("a"),
        fBlock(0, "text"),
        fText(D1),
        fText(D2),
        fText(D3),
        fStop(0),
        fMsgDelta(),
        fMsgStop(),
      ]),
    );
    assert.deepEqual(kinds(a), [0, 1, 1, 10, 11]);
    assert.equal(a[0].MsgID, "a");
    assert.equal(a[0].Model, "glm-5.3");
    assert.deepEqual(textOf(a), [D1, REWRITTEN]);
    assert.equal(a[3].Stop, "stop");
    assert.equal(a[3].AnthropicStop, "end_turn");
    assert.equal(a[4].Usage.Input, 1);
    assert.equal(a[4].Usage.Output, 1);

    // b: 流在指令中途 EOF，宿主 onStreamEnd 把尾巴原样补出（无 Stop）。
    const b = await session.callStream(
      { model: "GLM-5.3", accountId: "b" },
      sse([fStart("b"), fBlock(0, "text"), fText(D1), fText(D2)]),
    );
    assert.deepEqual(kinds(b), [0, 1, 1]);
    assert.deepEqual(textOf(b), [D1, D2]);

    // c: message_delta 也触发 flush-held。
    const c = await session.callStream(
      { model: "GLM-5.3", accountId: "c" },
      sse([fStart("c"), fBlock(0, "text"), fText(D1), fText(D2), fMsgDelta()]),
    );
    assert.deepEqual(kinds(c), [0, 1, 1, 10, 11]);
    assert.deepEqual(textOf(c), [D1, D2]);

    // d: message_stop 也触发 flush-held（无 Stop/Usage）。
    const d = await session.callStream(
      { model: "GLM-5.3", accountId: "d" },
      sse([fStart("d"), fBlock(0, "text"), fText(D1), fText(D2), fMsgStop()]),
    );
    assert.deepEqual(kinds(d), [0, 1, 1]);
    assert.deepEqual(textOf(d), [D1, D2]);

    // e: 只有 message_delta（无文本 delta）也能正常收尾。
    const e = await session.callStream(
      { model: "GLM-5.3", accountId: "e" },
      sse([fStart("e"), fBlock(0, "text"), fMsgDelta()]),
    );
    assert.deepEqual(kinds(e), [0, 10, 11]);
    assert.deepEqual(textOf(e), []);

    // f: 单 delta 内完整指令，立即重写并出文本。
    const f = await session.callStream(
      { model: "GLM-5.3", accountId: "f" },
      sse([fStart("f"), fBlock(0, "text"), fText(D1 + D2 + D3), fMsgDelta()]),
    );
    assert.deepEqual(kinds(f), [0, 1, 10, 11]);
    assert.deepEqual(textOf(f), [D1 + REWRITTEN]);
  });
});

test("forwardStream：tool_use / thinking / web_search / error / 业务码 / 坏帧", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const tool = await session.callStream(
      { model: "GLM-5.3", accountId: "tool" },
      sse([
        fBlock(0, "tool_use", { id: "toolu_1", name: "read" }),
        JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"path":"a.ts"}' },
        }),
        fStop(0),
        fMsgDelta("tool_use", { input_tokens: 2, output_tokens: 4 }),
      ]),
    );
    assert.deepEqual(kinds(tool), [6, 7, 10, 11]);
    assert.equal(tool[0].ID, "toolu_1");
    assert.equal(tool[0].Name, "read");
    assert.equal(tool[1].ID, "toolu_1");
    assert.equal(tool[1].Name, "read");
    assert.equal(tool[1].Text, '{"path":"a.ts"}');
    assert.equal(tool[2].Stop, "tool");
    assert.equal(tool[2].AnthropicStop, "tool_use");
    assert.equal(tool[3].Usage.Input, 2);
    assert.equal(tool[3].Usage.Output, 4);

    const thinking = await session.callStream(
      { model: "GLM-5.3", accountId: "think" },
      sse([
        fStart("think"),
        fBlock(0, "thinking", { thinking: "先想" }),
        JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "一下" },
        }),
        JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-fake" },
        }),
        fStop(0),
        fMsgDelta(),
      ]),
    );
    assert.deepEqual(kinds(thinking), [0, 3, 2, 2, 4, 10, 11]);
    assert.deepEqual(
      thinking.filter((e) => e.Kind === 2).map((e) => e.Text),
      ["先想", "一下"],
    );
    const sig = thinking.find((e) => e.Kind === 4);
    assert.equal(sig.Text, "sig-fake");
    assert.equal(sig.Name, "anthropic");

    const search = await session.callStream(
      { model: "GLM-5.3", accountId: "search" },
      sse([
        fBlock(0, "tool_use", { id: "srv_1", name: "web_search" }),
        JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: '{"query":"agent"}',
          },
        }),
        fStop(0),
        JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
        }),
      ]),
    );
    assert.deepEqual(kinds(search), [8, 10]);
    assert.equal(search[0].ID, "srv_1");
    assert.equal(search[0].Text, "agent");

    const err = await session.callStream(
      { model: "GLM-5.3", accountId: "err" },
      sse([
        JSON.stringify({
          type: "error",
          error: { type: "overloaded_error", message: "忙" },
        }),
      ]),
    );
    assert.equal(err.length, 1);
    assert.equal(err[0].Kind, 12);
    assert.equal(err[0].Text, "忙");
    assert.equal(err[0].Code, "overloaded_error");

    const biz = await session.callStream(
      { model: "GLM-5.3", accountId: "biz" },
      sse([JSON.stringify({ code: 1005, msg: "额度没了" })]),
    );
    assert.equal(biz.length, 1);
    assert.equal(biz[0].Kind, 12);
    assert.equal(biz[0].Text, "ZCode 的套餐额度用尽了：额度没了");
    assert.equal(biz[0].Code, "1005");
    assert.equal(biz[0].Status, 402);

    const bad = await session.callStream(
      { model: "GLM-5.3", accountId: "bad" },
      sse(["not-json"]),
    );
    assert.deepEqual(bad, []);
    const logs = JSON.stringify(await session.logs());
    assert.ok(logs.includes("上游帧不是 JSON 对象"));
  });
});

test("forwardStream：usage 在起始帧与结束帧之间按字段取最大值", async () => {
  await withPlugin({ nowMs: NOW }, async (session) => {
    const start = JSON.stringify({
      type: "message_start",
      message: {
        id: "merge", model: "glm-5.3",
        usage: {
          input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 80,
          cache_creation_input_tokens: 16,
          cache_creation: { ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 12 },
        },
      },
    });
    const delta = fMsgDelta("end_turn", { output_tokens: 7 });
    for (const frames of [[start, fBlock(0, "text"), fText("ok"), delta, fMsgStop()], [start, fBlock(0, "text"), fText("ok"), fMsgStop()]]) {
      const events = await session.callStream({ model: "GLM-5.3", accountId: "merge-usage" }, sse(frames));
      const usages = events.filter((e) => e.Kind === 11);
      assert.equal(usages.length, 1);
      const u = usages[0].Usage;
      assert.equal(u.Input, 20);
      assert.equal(u.CacheRead, 80);
      assert.equal(u.CacheWrite, 16);
      assert.equal(u.CacheWrite1h, 4, JSON.stringify(u));
      assert.equal(u.Output, frames.includes(delta) ? 7 : 1);
    }
  });
});
