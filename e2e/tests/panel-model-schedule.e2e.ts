// tests/panel-model-schedule.e2e.ts — 主路由「按时间段轮换」与「主路由目标」黑盒验收。
//
// 两条能力都走真实入口：
//   · 面板上新建/编辑已发布模型（策略下拉、时间段规则、星期多选、主路由目标、兜底目标），
//     保存后用 admin RPC 回读 scheduleRules/scheduleFallback/targetModel，并重新打开
//     编辑框断言界面上仍是保存的那些值——只断言元素存在不算数。
//   · schedule 真实路由与主路由目标转发：请求经网关前门 POST /v1/chat/completions 打两台
//     （或一台叶子）临时假上游，按「哪台上游收到了哪个模型名、哪把 key」断言路由落点；
//     只看网关回包证明不了请求走到哪儿去了。
//
// 时间窗口的断言口径：后端按网关本地时间判（go/internal/pipeline/schedule.go：
// [start,end) 左闭右开、空星期=每天、跨午夜后半段算开始那天的星期）。测试进程
// 与网关跑在同一台机器上，用同一个本地时刻现算窗口：命中窗口取 [Now-120m, Now+120m)，
// 不命中窗口取 [Now+200m, Now+320m)——留足边距，面板编辑与请求都在这个窗口里完成。
//
// 凭据都是编造的样例（sk-TESTONLY…），只用来证明请求真的带上了账号上那把 key。
import { expect } from 'e2e';
import type { Locator, Screen } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import {

  addAccount,
  adminRpc,
  clientCatalog,
  clientChat,
  dropPlatform,
  expectSamePage,
  login,
  markPage,
  publishedModel,
  rowOf,
  seedPlatform,
  setAccountKey,
} from './panel.ts';
import { startEphemeralUpstream } from './panel-upstream.ts';
import type { EphemeralUpstream, UpstreamHit } from './panel-upstream.ts';
import type { ServerResponse } from 'node:http';

const KEY_A = 'sk-TESTONLY-sched-a'; // privacy:allow — 编造的样例
const KEY_B = 'sk-TESTONLY-sched-b'; // privacy:allow — 编造的样例

/** 假上游的答复（OpenAI 方言）：模型名照问的那个回，正文一句 `ok`。 */
function answerChat(hit: UpstreamHit, res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion',
      model: hit.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
  );
}

function hhmm(minutes: number): string {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** 以当前本地分钟为中心现算窗口：命中当前时刻 / 完全错开当前时刻。 */
function windows(): { hit: [string, string]; miss: [string, string] } {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  return {
    hit: [hhmm(mins - 120), hhmm(mins + 120)],
    miss: [hhmm(mins + 200), hhmm(mins + 320)],
  };
}

/** 某个假上游收到的 chat 请求（按先后）。 */
function chatHits(upstream: EphemeralUpstream): UpstreamHit[] {
  return upstream.hits.filter((entry) => entry.path.endsWith('/chat/completions'));
}

async function openModelsPage(screen: Screen): Promise<void> {
  await screen.getByRole('link', { name: '主路由模型' }).click();
  await expect(screen.getByRole('heading', { name: '主路由模型' })).toBeVisible();
}

async function toTargetsTab(dialog: Locator): Promise<void> {
  await dialog.getByRole('tab', { name: /平台目标/ }).click();
}

async function toBasicTab(dialog: Locator): Promise<void> {
  await dialog.getByRole('tab', { name: '基本' }).click();
}

/** 在策略下拉里选一项，等下拉真的收起。 */
async function pickStrategy(screen: Screen, dialog: Locator, label: string): Promise<void> {
  await dialog.getByRole('combobox', { name: '策略' }).click();
  await screen.getByRole('option', { name: label, exact: true }).click();
  await expect(dialog.getByRole('combobox', { name: '策略' })).toContainText(label);
}

/**
 * schedule 的规则目标编辑器：按规则容器（aria-label「时间段规则 N」）定位，
 * 不按弹窗里 combobox 的 nth 数——选了「主路由」的编辑器同样有一个平台组下拉，
 * nth 数会把规则、兜底错位。
 */
function ruleEditor(dialog: Locator, ruleIndex: number): Locator {
  return dialog.getByLabel(`时间段规则 ${ruleIndex + 1}`, { exact: true });
}

/**
 * schedule 的兜底目标编辑器：兜底容器没有 aria-label（认不出容器），但它在时间段区
 * DOM 次序上排在所有规则之后，是最后一个目标编辑器。本套件里兜底恒为直连，
 * 所以它的平台组下拉是最后一个「平台组」combobox、平台模型框是最后一个直连文本框。
 * 规则编辑器一律按上面的容器定位，不与这条 last() 混用。
 */
function fallbackGroupPicker(dialog: Locator): Locator {
  return dialog.getByRole('combobox', { name: '平台组' }).last();
}

function fallbackModelBox(dialog: Locator): Locator {
  return dialog.getByRole('textbox', { name: '平台模型 id' }).last();
}

/** 普通目标列表里第 index 个目标编辑器（aria-label「目标 N」的卡片，schedule 时不渲染）。 */
function targetEditor(dialog: Locator, targetIndex: number): Locator {
  return dialog.getByLabel(`目标 ${targetIndex + 1}`, { exact: true });
}

/**
 * 在给定目标编辑器里选平台组并手填平台模型 id（目录为空时 ModelPicker 退回手填）。
 * 编辑器由调用方按规则/兜底/目标容器定位，编辑器内各选择器唯一。
 */
async function fillDirectTarget(
  screen: Screen,
  editor: Locator,
  platformLabel: RegExp,
  upstreamModel: string,
): Promise<void> {
  await editor.getByRole('combobox', { name: '平台组' }).click();
  await screen.getByRole('option', { name: platformLabel }).click();
  const model = editor.getByRole('textbox', { name: '平台模型 id' });
  await expect(model).toBeVisible();
  await model.fill(upstreamModel);
  await expect(model).toHaveValue(upstreamModel);
}

/** 在兜底编辑器里选平台组并手填平台模型 id（定位口径见 fallbackGroupPicker）。 */
async function fillFallbackDirectTarget(
  screen: Screen,
  dialog: Locator,
  platformLabel: RegExp,
  upstreamModel: string,
): Promise<void> {
  await fallbackGroupPicker(dialog).click();
  await screen.getByRole('option', { name: platformLabel }).click();
  const model = fallbackModelBox(dialog);
  await expect(model).toBeVisible();
  await model.fill(upstreamModel);
  await expect(model).toHaveValue(upstreamModel);
}

/**
 * 在给定目标编辑器里把平台组下拉切到「主路由」，再在「主路由模型」下拉选已发布模型。
 * 候选里必须有被指的模型、不能有当前模型自己；平台组下拉本身要回显「主路由」。
 */
async function pickMainRouterTarget(
  screen: Screen,
  editor: Locator,
  dialog: Locator,
  childId: string,
  selfId: string,
): Promise<void> {
  // 类型切换按钮已下线：旧的「嵌套主路由」「平台直连」按钮在弹窗里不该再出现。
  await expect(dialog.getByRole('button', { name: '嵌套主路由' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '平台直连' })).toHaveCount(0);
  await editor.getByRole('combobox', { name: '平台组' }).click();
  await screen.getByRole('option', { name: '主路由', exact: true }).click();
  await expect(editor.getByRole('combobox', { name: '平台组' })).toContainText('主路由');
  const picker = editor.getByRole('combobox', { name: '主路由模型' });
  await expect(picker).toBeVisible();
  await picker.click();
  await expect(screen.getByRole('option', { name: childId, exact: true })).toBeVisible();
  await expect(screen.getByRole('option', { name: selfId, exact: true })).toHaveCount(0);
  await screen.getByRole('option', { name: childId, exact: true }).click();
  await expect(picker).toContainText(childId);
}

/**
 * schedule 的平台目标页只摆时间段规则与兜底：主目标行、「加一个目标」、
 * 「排序」都不渲染。只剩规则与兜底两个目标编辑器的平台组下拉。
 */
async function expectNoMainTargetsInSchedule(dialog: Locator): Promise<void> {
  await expect(dialog.getByText('目标 1', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '加一个目标' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '排序', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: '完成排序' })).toHaveCount(0);
}

/** 铺一个指向临时假上游的开放平台并给它加账号写 key，返回平台 id。 */
async function seedRoutedPlatform(input: {
  id: string;
  label: string;
  upstream: EphemeralUpstream;
  alias: string;
  key: string;
}): Promise<string> {
  await seedPlatform({
    id: input.id,
    label: input.label,
    kind: 'openai',
    baseUrl: `${input.upstream.base}/v1`,
  });
  const account = await addAccount(input.id, input.alias);
  await setAccountKey(account, input.key);
  return input.id;
}

async function deleteModelQuietly(id: string): Promise<void> {
  await adminRpc('DeletePublishedModel', { id }).catch(() => {});
}

// ── 1) 面板配置：两条规则 + 兜底，保存读回、重开回填、start==end 拦截 ──────────

test('主路由模型：面板新建按时间段轮换，星期多选、两条规则（含主路由目标）与兜底存住且重开回填，开始等于结束被拦截', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-sched-cfg';
  const label = 'E2E 时间段站';
  const modelId = 'e2e-sched-model';
  const childId = 'e2e-sched-child';
  try {
    await seedPlatform({
      id: platform,
      label,
      kind: 'openai',
      baseUrl: 'https://probe.example/v1',
    });
    // 主路由候选来自已发布模型：先用 API 铺一条子主路由（它不在本用例的面板动线里，
    // 本用例验的是「面板把规则目标配成主路由目标」；主路由目标的真实转发在第三条用例里验）。
    await adminRpc('SavePublishedModel', {
      model: {
        id: childId,
        displayName: childId,
        enabled: true,
        strategy: 'single',
        targets: [{ groupName: platform, upstreamModel: 'sched-child-leaf', weight: 1, enabled: true }],
      },
    });
    expect((await publishedModel(childId))?.targets?.[0]?.upstreamModel).toBe('sched-child-leaf');

    await app.open();
    await login(screen);
    await openModelsPage(screen);

    await screen.getByRole('button', { name: '新增' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('对外 id').fill(modelId);
    await dialog.getByLabel('显示名').fill('E2E 时间段轮换');

    // 策略切「按时间段轮换」：下拉里该项出现且能选中，目标页随之出现规则与兜底。
    await dialog.getByRole('combobox', { name: '策略' }).click();
    await expect(screen.getByRole('option', { name: '按时间段轮换', exact: true })).toBeVisible();
    await browser.keyboard.press('Escape');
    await expect(screen.getByRole('option', { name: '按时间段轮换', exact: true })).toBeHidden();
    await pickStrategy(screen, dialog, '按时间段轮换');

    await toTargetsTab(dialog);
    await expect(dialog.getByText('时间段规则 1')).toBeVisible();
    await expect(dialog.getByText('其他时间段兜底')).toBeVisible();
    // schedule 只渲染规则与兜底：没有主目标行、加目标按钮与排序按钮。
    await expectNoMainTargetsInSchedule(dialog);
    // 兜底还没选目标时保存灰着，并说清缺什么。
    await expect(dialog.getByText('其他时间段兜底还没选目标')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();

    // 第一条规则：星期多选只勾周一、周三，其余没勾；起止填 09:00–18:00。
    // 都在规则 1 容器里定位，不数弹窗里按钮的 nth。
    const weekday = (day: string, rule: number): Locator =>
      ruleEditor(dialog, rule).getByRole('button', { name: day, exact: true });
    await weekday('周一', 0).click();
    await weekday('周三', 0).click();
    await expect(weekday('周一', 0)).toHaveAttribute('aria-pressed', 'true');
    await expect(weekday('周三', 0)).toHaveAttribute('aria-pressed', 'true');
    await expect(weekday('周二', 0)).toHaveAttribute('aria-pressed', 'false');
    await expect(weekday('周五', 0)).toHaveAttribute('aria-pressed', 'false');
    await ruleEditor(dialog, 0).getByLabel('开始时间').fill('09:00');
    await ruleEditor(dialog, 0).getByLabel('结束时间').fill('18:00');

    // 第一条规则目标：平台直连，就在规则 1 的编辑器里。
    await fillDirectTarget(screen, ruleEditor(dialog, 0), /^E2E 时间段站/, 'sched-leaf-a');

    // 加第二条规则；不勾任何星期 = 每天生效，界面上要明说。
    await dialog.getByRole('button', { name: '加一条时间段规则' }).click();
    await expect(dialog.getByText('时间段规则 2')).toBeVisible();
    await expect(dialog.getByText('不选星期就是每天生效')).toBeVisible();
    await expect(weekday('周一', 1)).toHaveAttribute('aria-pressed', 'false');
    await ruleEditor(dialog, 1).getByLabel('开始时间').fill('22:00');
    await ruleEditor(dialog, 1).getByLabel('结束时间').fill('02:00');

    // 第二条规则目标：在规则 2 编辑器的平台组下拉点「主路由」，再选已发布子模型；
    // 候选里有子模型、没有当前模型自己（pickMainRouterTarget 里断言）。
    await pickMainRouterTarget(screen, ruleEditor(dialog, 1), dialog, childId, modelId);

    // 兜底目标：平台直连到另一条叶子模型，就在兜底编辑器里——规则 2 已是主路由目标，
    // 它的平台组下拉还占一位，按弹窗 nth 数兜底会串到规则 2 头上。
    await fillFallbackDirectTarget(screen, dialog, /^E2E 时间段站/, 'sched-leaf-b');

    // start == end：前端当场拦截并说清，保存灰着。
    await ruleEditor(dialog, 1).getByLabel('结束时间').fill('22:00');
    await expect(dialog.getByText('开始时间和结束时间不能相同')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    await ruleEditor(dialog, 1).getByLabel('结束时间').fill('02:00');
    await expect(dialog.getByText('开始时间和结束时间不能相同')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();

    await markPage(browser);
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();
    await expectSamePage(browser);

    // 保存后服务端读回：策略、两条规则（星期/起止/目标形状）、兜底逐项对上。
    const stored = await publishedModel(modelId);
    expect(stored?.strategy).toBe('schedule');
    // schedule 保存不带主目标：targets 必须为空。
    expect(stored?.targets ?? []).toEqual([]);
    expect(stored?.scheduleRules).toHaveLength(2);
    expect(stored?.scheduleRules?.[0]?.weekdays).toEqual([1, 3]);
    expect(stored?.scheduleRules?.[0]?.start).toBe('09:00');
    expect(stored?.scheduleRules?.[0]?.end).toBe('18:00');
    expect(stored?.scheduleRules?.[0]?.target?.groupName).toBe(platform);
    expect(stored?.scheduleRules?.[0]?.target?.upstreamModel).toBe('sched-leaf-a');
    expect(stored?.scheduleRules?.[0]?.target?.targetModel ?? '').toBe('');
    expect(stored?.scheduleRules?.[1]?.weekdays ?? []).toEqual([]);
    expect(stored?.scheduleRules?.[1]?.start).toBe('22:00');
    expect(stored?.scheduleRules?.[1]?.end).toBe('02:00');
    expect(stored?.scheduleRules?.[1]?.target?.targetModel).toBe(childId);
    expect(stored?.scheduleRules?.[1]?.target?.groupName ?? '').toBe('');
    expect(stored?.scheduleFallback?.groupName).toBe(platform);
    expect(stored?.scheduleFallback?.upstreamModel).toBe('sched-leaf-b');

    // 列表行上直接摆着规则时段与兜底。
    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await expect(row).toContainText('09:00–18:00');
    await expect(row).toContainText('22:00–02:00');
    await expect(row).toContainText(`兜底：${platform} / sched-leaf-b`);

    // 重新打开编辑框：策略、星期勾选、起止、规则目标、兜底都还是存下来的那些值。
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(edit).toBeVisible();
    await toBasicTab(edit);
    await expect(edit.getByRole('combobox', { name: '策略' })).toContainText('按时间段轮换');
    await toTargetsTab(edit);
    await expect(edit.getByLabel('开始时间').nth(0)).toHaveValue('09:00');
    await expect(edit.getByLabel('结束时间').nth(0)).toHaveValue('18:00');
    await expect(edit.getByLabel('开始时间').nth(1)).toHaveValue('22:00');
    await expect(edit.getByLabel('结束时间').nth(1)).toHaveValue('02:00');
    await expect(edit.getByRole('button', { name: '周一', exact: true }).nth(0)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(edit.getByRole('button', { name: '周三', exact: true }).nth(0)).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(edit.getByRole('button', { name: '周一', exact: true }).nth(1)).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(edit.getByText('不选星期就是每天生效')).toBeVisible();
    // 重开同样没有主目标行/加目标/排序；规则 2 的平台组回显「主路由」、主路由模型回显子模型 id。
    await expectNoMainTargetsInSchedule(edit);
    await expect(ruleEditor(edit, 1).getByRole('combobox', { name: '平台组' })).toContainText('主路由');
    await expect(ruleEditor(edit, 1).getByRole('combobox', { name: '主路由模型' })).toContainText(childId);
    await expect(ruleEditor(edit, 0).getByRole('textbox', { name: '平台模型 id' })).toHaveValue('sched-leaf-a');
    await expect(fallbackModelBox(edit)).toHaveValue('sched-leaf-b');
    await browser.keyboard.press('Escape');
    await expect(edit).toBeHidden();
  } finally {
    await deleteModelQuietly(modelId);
    await deleteModelQuietly(childId);
    await dropPlatform(platform).catch(() => {});
  }
});

// ── 2) schedule 真实路由：命中走规则目标假上游，不命中走兜底假上游 ──────────────

test('主路由模型：时间段轮换命中当前时间走规则目标假上游，改存不命中的窗口后走兜底假上游', async ({
  app,
  screen,
}) => {
  const upstreamA = await startEphemeralUpstream(answerChat);
  const upstreamB = await startEphemeralUpstream(answerChat);
  const platformA = 'e2e-sched-hit';
  const platformB = 'e2e-sched-miss';
  const modelId = 'e2e-sched-route';
  const win = windows();
  try {
    await seedRoutedPlatform({
      id: platformA,
      label: 'E2E 时段命中站',
      upstream: upstreamA,
      alias: '时段命中一号',
      key: KEY_A,
    });
    await seedRoutedPlatform({
      id: platformB,
      label: 'E2E 时段兜底站',
      upstream: upstreamB,
      alias: '时段兜底一号',
      key: KEY_B,
    });

    await app.open();
    await login(screen);
    await openModelsPage(screen);

    // 面板新建 schedule 模型：规则（每天）窗口正罩住当前时间 → 目标 A；
    // 兜底 → 平台 B。目标都在各自规则/兜底编辑器里填，不数弹窗 nth。
    await screen.getByRole('button', { name: '新增' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('对外 id').fill(modelId);
    await dialog.getByLabel('显示名').fill('E2E 时间段路由');
    await pickStrategy(screen, dialog, '按时间段轮换');
    await toTargetsTab(dialog);
    await expectNoMainTargetsInSchedule(dialog);
    await expect(dialog.getByText('不选星期就是每天生效')).toBeVisible();
    await ruleEditor(dialog, 0).getByLabel('开始时间').fill(win.hit[0]);
    await ruleEditor(dialog, 0).getByLabel('结束时间').fill(win.hit[1]);
    await fillDirectTarget(screen, ruleEditor(dialog, 0), /^E2E 时段命中站/, 'route-leaf-a');
    await fillFallbackDirectTarget(screen, dialog, /^E2E 时段兜底站/, 'route-leaf-b');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    const stored = await publishedModel(modelId);
    expect(stored?.strategy).toBe('schedule');
    expect(stored?.targets ?? []).toEqual([]);
    expect(stored?.scheduleRules?.[0]?.start).toBe(win.hit[0]);
    expect(stored?.scheduleRules?.[0]?.end).toBe(win.hit[1]);
    expect(await clientCatalog()).toContain(modelId);

    // 请求经网关真实转发：命中规则 → A 上游收到 route-leaf-a 与 A 的 key，B 没收到。
    const hitAnswer = await clientChat({ model: modelId, content: 'say ok' });
    expect(hitAnswer.status).toBe(200);
    const hitPayload = (await hitAnswer.json()) as { model?: string };
    expect(hitPayload.model).toBe(modelId);
    expect(chatHits(upstreamA)).toHaveLength(1);
    expect(chatHits(upstreamA)[0]?.model).toBe('route-leaf-a');
    expect(chatHits(upstreamA)[0]?.authorization).toContain(KEY_A);
    expect(chatHits(upstreamB)).toHaveLength(0);

    // 面板里把规则窗口改成不罩当前时间的，保存读回。
    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(edit).toBeVisible();
    await toTargetsTab(edit);
    await expectNoMainTargetsInSchedule(edit);
    await ruleEditor(edit, 0).getByLabel('开始时间').fill(win.miss[0]);
    await ruleEditor(edit, 0).getByLabel('结束时间').fill(win.miss[1]);
    await edit.getByRole('button', { name: '保存' }).click();
    await expect(edit).toBeHidden();

    const after = await publishedModel(modelId);
    expect(after?.strategy).toBe('schedule');
    expect(after?.targets ?? []).toEqual([]);
    expect(after?.scheduleRules?.[0]?.start).toBe(win.miss[0]);
    expect(after?.scheduleRules?.[0]?.end).toBe(win.miss[1]);

    // 再请求：规则不命中 → 兜底 B 上游收到 route-leaf-b 与 B 的 key，A 没有新增命中。
    const missAnswer = await clientChat({ model: modelId, content: 'say ok again' });
    expect(missAnswer.status).toBe(200);
    const missPayload = (await missAnswer.json()) as { model?: string };
    expect(missPayload.model).toBe(modelId);
    expect(chatHits(upstreamB)).toHaveLength(1);
    expect(chatHits(upstreamB)[0]?.model).toBe('route-leaf-b');
    expect(chatHits(upstreamB)[0]?.authorization).toContain(KEY_B);
    expect(chatHits(upstreamA)).toHaveLength(1);
  } finally {
    await deleteModelQuietly(modelId);
    await dropPlatform(platformA).catch(() => {});
    await dropPlatform(platformB).catch(() => {});
    await upstreamA.close();
    await upstreamB.close();
  }
});

// ── 3) 主路由目标：面板配置、真实转发到叶子、停用子模型后回落 ───────────────────

test('主路由模型：主路由目标经网关转发到子模型叶子上游，停用子模型后回落直连兜底目标', async ({
  app,
  screen,
}) => {
  const leaf = await startEphemeralUpstream(answerChat);
  const direct = await startEphemeralUpstream(answerChat);
  const leafPlatform = 'e2e-nest-leaf';
  const directPlatform = 'e2e-nest-direct';
  const childId = 'e2e-nest-child';
  const parentId = 'e2e-nest-parent';
  try {
    await seedRoutedPlatform({
      id: leafPlatform,
      label: 'E2E 嵌套叶子站',
      upstream: leaf,
      alias: '嵌套叶子一号',
      key: KEY_A,
    });
    await seedRoutedPlatform({
      id: directPlatform,
      label: 'E2E 嵌套兜底站',
      upstream: direct,
      alias: '嵌套兜底一号',
      key: KEY_B,
    });

    await app.open();
    await login(screen);
    await openModelsPage(screen);

    // 面板上建子主路由：单一目标直连叶子平台。
    await screen.getByRole('button', { name: '新增' }).click();
    const childDialog = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(childDialog).toBeVisible();
    await childDialog.getByLabel('对外 id').fill(childId);
    await childDialog.getByLabel('显示名').fill('E2E 嵌套子模型');
    await toTargetsTab(childDialog);
    await fillDirectTarget(screen, targetEditor(childDialog, 0), /^E2E 嵌套叶子站/, 'nest-leaf-model');
    await childDialog.getByRole('button', { name: '保存' }).click();
    await expect(childDialog).toBeHidden();
    expect((await publishedModel(childId))?.targets?.[0]?.upstreamModel).toBe('nest-leaf-model');
    expect(await clientCatalog()).toContain(childId);

    // 面板上建父主路由（依次回退）：目标1 的平台组选「主路由」→ 子模型；目标2 直连兜底平台。
    await screen.getByRole('button', { name: '新增' }).click();
    const dialog = screen.getByRole('dialog', { name: '新增主路由模型' });
    await expect(dialog).toBeVisible();
    // 弹窗记住上次停在「平台目标」页：先切回「基本」页才有对外 id 那格。
    await toBasicTab(dialog);
    await dialog.getByLabel('对外 id').fill(parentId);
    await dialog.getByLabel('显示名').fill('E2E 嵌套父模型');
    await pickStrategy(screen, dialog, '依次回退');
    await toTargetsTab(dialog);

    // 先加第二目标并在「目标 2」编辑器里填直连（与第一目标谁先谁后无关，各自容器定位）。
    await dialog.getByRole('button', { name: '加一个目标' }).click();
    await fillDirectTarget(screen, targetEditor(dialog, 1), /^E2E 嵌套兜底站/, 'nest-direct-model');

    // 第一目标：平台组下拉点「主路由」再选子模型——候选里有子模型、没有父模型自己，
    // 后端成环校验的提示在场（pickMainRouterTarget 里断言候选与按钮下线）。
    await pickMainRouterTarget(screen, targetEditor(dialog, 0), dialog, childId, parentId);
    await expect(dialog.getByText(/后端保存时会校验是否成环/)).toBeVisible();

    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    const storedParent = await publishedModel(parentId);
    expect(storedParent?.strategy).toBe('fallback');
    expect(storedParent?.targets).toHaveLength(2);
    expect(storedParent?.targets?.[0]?.targetModel).toBe(childId);
    expect(storedParent?.targets?.[0]?.groupName ?? '').toBe('');
    expect(storedParent?.targets?.[0]?.upstreamModel ?? '').toBe('');
    expect(storedParent?.targets?.[1]?.groupName).toBe(directPlatform);
    expect(storedParent?.targets?.[1]?.upstreamModel).toBe('nest-direct-model');

    const parentRow = rowOf(screen, parentId);
    await expect(parentRow).toBeVisible();
    await expect(parentRow).toContainText(`主路由 / ${childId}`);

    // 请求父主路由：经网关展开主路由目标到子模型的叶子上游，收到的是叶子模型名；兜底上游没动。
    const answer = await clientChat({ model: parentId, content: 'say ok' });
    expect(answer.status).toBe(200);
    const payload = (await answer.json()) as { model?: string };
    expect(payload.model).toBe(parentId);
    expect(chatHits(leaf)).toHaveLength(1);
    expect(chatHits(leaf)[0]?.model).toBe('nest-leaf-model');
    expect(chatHits(leaf)[0]?.authorization).toContain(KEY_A);
    expect(chatHits(direct)).toHaveLength(0);

    // 面板上停用子模型（列表行的停用按钮 → 确认框），服务端 enabled 变 false。
    // 子行按行首的对外 id 认：父行正文里也带着这个 id（「主路由 / e2e-nest-child」），子串定位会串。
    const childRow = screen.getByRole('row', { name: new RegExp(`^${childId}`) });
    await expect(childRow).toBeVisible();
    await childRow.getByRole('button', { name: '停用' }).click();
    const confirm = screen.getByRole('dialog', { name: '确认停用该模型？' });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(childId);
    await confirm.getByRole('button', { name: '停用' }).click();
    await expect(confirm).toBeHidden();
    expect((await publishedModel(childId))?.enabled).not.toBe(true); // proto3 JSON 省略 false；行上「已停用」徽章兜底证明
    await expect(screen.getByRole('row', { name: new RegExp(`^${childId}`) })).toContainText('已停用');

    // 再请求父主路由：子模型停用不可用 → 回落第二个直连目标，叶子上游没有新增命中。
    const fallbackAnswer = await clientChat({ model: parentId, content: 'say ok again' });
    expect(fallbackAnswer.status).toBe(200);
    const fallbackPayload = (await fallbackAnswer.json()) as { model?: string };
    expect(fallbackPayload.model).toBe(parentId);
    expect(chatHits(direct)).toHaveLength(1);
    expect(chatHits(direct)[0]?.model).toBe('nest-direct-model');
    expect(chatHits(direct)[0]?.authorization).toContain(KEY_B);
    expect(chatHits(leaf)).toHaveLength(1);
  } finally {
    await deleteModelQuietly(parentId);
    await deleteModelQuietly(childId);
    await dropPlatform(leafPlatform).catch(() => {});
    await dropPlatform(directPlatform).catch(() => {});
    await leaf.close();
    await direct.close();
  }
});

// ── 4) 回归：已有直连目标的模型切到 schedule，旧主目标不能拦保存、不能进保存单 ──────
//
// 旧实现下草稿里的主目标还挂在弹窗里：切 schedule 后它仍参与校验（重复/没填全会灰掉保存），
// 且保存单里带着 targets 被后端拒。钉住三件事：切过去后主目标列表不渲染、
// 填一条规则与兜底能保存、服务端读回 strategy=schedule 且 targets 为空。变异验证：
// 把「schedule 时 targets 发空」退回去，这条要么存不进、要么读回 targets 非空而红。

test('主路由模型：已有直连目标的依次回退模型切到按时间段轮换，保存后服务端 targets 为空且重开回显正确', async ({
  app,
  screen,
  browser,
}) => {
  const platform = 'e2e-sched-switch';
  const label = 'E2E 切换站';
  const modelId = 'e2e-sched-switch-model';
  try {
    await seedPlatform({
      id: platform,
      label,
      kind: 'openai',
      baseUrl: 'https://probe.example/v1',
    });
    // 先用 API 铺一条已有直连目标的依次回退模型（面板动线从「编辑它」开始）。
    await adminRpc('SavePublishedModel', {
      model: {
        id: modelId,
        displayName: 'E2E 切换模型',
        enabled: true,
        strategy: 'fallback',
        targets: [{ groupName: platform, upstreamModel: 'orig-leaf', weight: 1, enabled: true }],
      },
    });
    const seeded = await publishedModel(modelId);
    expect(seeded?.strategy).toBe('fallback');
    expect(seeded?.targets?.[0]?.upstreamModel).toBe('orig-leaf');

    await app.open();
    await login(screen);
    await openModelsPage(screen);

    const row = rowOf(screen, modelId);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(edit).toBeVisible();
    await toBasicTab(edit);
    await expect(edit.getByRole('combobox', { name: '策略' })).toContainText('依次回退');

    // 切到按时间段轮换：平台目标页不再渲染主目标行/加目标/排序，旧直连草稿原样消失在界面上。
    await pickStrategy(screen, edit, '按时间段轮换');
    await toTargetsTab(edit);
    await expectNoMainTargetsInSchedule(edit);
    await expect(edit.getByText('时间段规则 1')).toBeVisible();
    await expect(edit.getByText('其他时间段兜底')).toBeVisible();
    // 界面上只剩规则与兜底两个直连编辑器的模型框（旧主目标的 orig-leaf 编辑器不在了）：
    // 两格都是空的，刚从服务端读到的 orig-leaf 没有被哪个编辑器接着。
    await expect(edit.getByRole('textbox', { name: '平台模型 id' })).toHaveCount(2);
    await expect(ruleEditor(edit, 0).getByRole('textbox', { name: '平台模型 id' })).toHaveValue('');
    await expect(fallbackModelBox(edit)).toHaveValue('');
    // 兜底还没填，保存灰着——灰的理由只能是缺兜底，不能是旧主目标残留在校验里。
    await expect(edit.getByText('其他时间段兜底还没选目标')).toBeVisible();
    await expect(edit.getByRole('button', { name: '保存' })).toBeDisabled();

    // 填一条规则（每天 09:00–18:00 → switch-leaf-a）与兜底（→ switch-leaf-b）。
    await ruleEditor(edit, 0).getByLabel('开始时间').fill('09:00');
    await ruleEditor(edit, 0).getByLabel('结束时间').fill('18:00');
    await fillDirectTarget(screen, ruleEditor(edit, 0), /^E2E 切换站/, 'switch-leaf-a');
    await fillFallbackDirectTarget(screen, edit, /^E2E 切换站/, 'switch-leaf-b');
    await expect(edit.getByRole('button', { name: '保存' })).toBeEnabled();

    await markPage(browser);
    await edit.getByRole('button', { name: '保存' }).click();
    await expect(edit).toBeHidden();
    await expectSamePage(browser);

    // 服务端读回：策略已切、主目标清空、规则与兜底正是刚填的那两个。
    const stored = await publishedModel(modelId);
    expect(stored?.strategy).toBe('schedule');
    expect(stored?.targets ?? []).toEqual([]);
    expect(stored?.scheduleRules).toHaveLength(1);
    expect(stored?.scheduleRules?.[0]?.weekdays ?? []).toEqual([]);
    expect(stored?.scheduleRules?.[0]?.start).toBe('09:00');
    expect(stored?.scheduleRules?.[0]?.end).toBe('18:00');
    expect(stored?.scheduleRules?.[0]?.target?.groupName).toBe(platform);
    expect(stored?.scheduleRules?.[0]?.target?.upstreamModel).toBe('switch-leaf-a');
    expect(stored?.scheduleFallback?.groupName).toBe(platform);
    expect(stored?.scheduleFallback?.upstreamModel).toBe('switch-leaf-b');

    // 再打开回显：策略、规则时段与两个直连目标都还是存下来的那些值，主目标仍不渲染。
    const rowAgain = rowOf(screen, modelId);
    await expect(rowAgain).toBeVisible();
    await rowAgain.getByRole('button', { name: '编辑' }).click();
    const reopened = screen.getByRole('dialog', { name: '编辑主路由模型' });
    await expect(reopened).toBeVisible();
    await toBasicTab(reopened);
    await expect(reopened.getByRole('combobox', { name: '策略' })).toContainText('按时间段轮换');
    await toTargetsTab(reopened);
    await expectNoMainTargetsInSchedule(reopened);
    await expect(ruleEditor(reopened, 0).getByLabel('开始时间')).toHaveValue('09:00');
    await expect(ruleEditor(reopened, 0).getByLabel('结束时间')).toHaveValue('18:00');
    await expect(ruleEditor(reopened, 0).getByRole('combobox', { name: '平台组' })).toContainText(label);
    await expect(ruleEditor(reopened, 0).getByRole('textbox', { name: '平台模型 id' })).toHaveValue('switch-leaf-a');
    await expect(fallbackGroupPicker(reopened)).toContainText(label);
    await expect(fallbackModelBox(reopened)).toHaveValue('switch-leaf-b');
    await browser.keyboard.press('Escape');
    await expect(reopened).toBeHidden();
  } finally {
    await deleteModelQuietly(modelId);
    await dropPlatform(platform).catch(() => {});
  }
});
