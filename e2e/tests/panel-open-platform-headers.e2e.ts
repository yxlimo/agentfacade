// tests/panel-open-platform-headers.e2e.ts — 开放平台的注入头在面板上的闭环。
//
// 造平台走面板（填头、保存），但「值还在」这一步必须先刷新页面：只有从服务端
// ListUpstreams 读回来的 upstream.headers 才算数，客户端缓存里的草稿不算。
// 删光所有行保存那一步同理，刷新之后再打开弹窗才钉住「删光 = 清空」。
// 列表行不再摘要注入头：读回值看弹窗字段与 upstreamById 的服务端那一份。

import { expect } from 'e2e';
import { test } from '@e2e-dev/web';
import type { Browser } from '@e2e-dev/web';
import type { Locator, Screen } from 'e2e';
import {
  dropPlatform,
  expectSamePage,
  markPage,
  openPlatforms,
  upstreamById,
} from './panel.ts';

// 路由地址由地址生成且去掉域名后缀：open-headers.example 只留 open-headers。
const ID = 'open-headers';
const LABEL = 'E2E 注入头站';
const BASE_URL = 'https://open-headers.example/v1';

/** 找到平台上那一行（按名字）。 */
function rowOf(screen: Screen, text: string): Locator {
  return screen.getByRole('row').filter({ hasText: text });
}

/** 弹窗底部提交按钮在窄视口外时，从当前焦点逐个 Tab 到目标按钮再回车。 */
async function submitDialogByKeyboard(
  browser: Browser,
  submitName: string,
): Promise<void> {
  let found = false;
  for (let i = 0; i < 40; i++) {
    await browser.keyboard.press('Tab');
    const focused = await browser.evaluate<string>(
      'document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent || ""',
    );
    if (focused.trim() === submitName) {
      found = true;
      break;
    }
  }
  if (!found) {
    throw new Error(`焦点在 40 次 Tab 内没有到「${submitName}」按钮`);
  }
  await browser.keyboard.press('Enter');
}

test('开放平台注入头：刷新后从服务端读回、删光清空、EN 文案', async ({
  app,
  screen,
  browser,
}) => {
  // 上一条用例失败跳过收尾时，这里不能撞「已存在」。
  await dropPlatform(ID).catch(() => {});
  await app.open();
  await openPlatforms(screen, browser);

  try {
    // 造一个带一条注入头的开放平台，走面板保存。id 由地址生成。
    await screen.getByRole('button', { name: '新增平台' }).click();
    const add = screen.getByRole('dialog', { name: '新增平台' });
    await expect(add).toBeVisible();
    await expect(add.getByLabel('路由地址')).toHaveCount(0);
    await add.getByLabel('名字').fill(LABEL);
    await add.getByLabel('OpenAI 兼容地址（responses）').fill(BASE_URL);
    await add.getByRole('button', { name: '增加' }).click();
    await add.getByLabel('头名 1').fill('x-env');
    await add.getByLabel('头值 1').fill('{session-id}');

    await markPage(browser);
    await add.getByLabel('头值 1').focus();
    await submitDialogByKeyboard(browser, '加上');
    await expect(add).toBeHidden();
    await expect(rowOf(screen, LABEL)).toBeVisible();
    await expectSamePage(browser);

    // 刷新：弹窗里那一条只能来自服务端 ListUpstreams 的 upstream.headers。
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    const row = rowOf(screen, LABEL);
    await expect(row).toBeVisible();
    await expect(row).toContainText(ID);
    await expect(row).not.toContainText('open-headers-example');
    const saved = await upstreamById(ID);
    expect(saved?.label).toBe(LABEL);
    expect(saved?.baseUrl).toBe(BASE_URL);
    expect(saved?.kind).toBe('api');
    expect(saved?.bases).toEqual({ responses: BASE_URL });
    expect(saved?.defaultProtocol).toBe('responses');
    expect(saved?.headers).toEqual([{ name: 'x-env', value: '{session-id}' }]);

    await row.getByRole('button', { name: '编辑' }).click();
    const dialog = screen.getByRole('dialog', { name: `改平台 ${LABEL}` });
    await expect(dialog.getByLabel('头名 1')).toHaveValue('x-env');
    await expect(dialog.getByLabel('头值 1')).toHaveValue('{session-id}');
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(dialog).toBeHidden();

    // EN：弹窗文案换成英文词条。
    await screen.getByRole('button', { name: '语言' }).click();
    await screen.getByRole('menuitem', { name: 'English' }).click();
    await row.getByRole('button', { name: 'Edit' }).click();
    const enDialog = screen.getByRole('dialog');
    await expect(enDialog.getByText('Request header injection')).toBeVisible();
    await expect(enDialog.getByLabel('Header name 1')).toHaveValue('x-env');
    await enDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(enDialog).toBeHidden();
    await screen.getByRole('button', { name: 'Language' }).click();
    await screen.getByRole('menuitem', { name: '中文' }).click();

    // 删光所有行、保存：这一格发的是空列表，不是「这一格不出现」。
    await markPage(browser);
    await row.getByRole('button', { name: '编辑' }).click();
    const edit = screen.getByRole('dialog', { name: `改平台 ${LABEL}` });
    await edit.getByRole('button', { name: '删掉第 1 条' }).click();
    await expect(edit.getByLabel('头名 1')).toHaveCount(0);
    await edit.getByRole('button', { name: '保存' }).click();
    await expect(edit).toBeHidden();
    await expectSamePage(browser);
    expect((await upstreamById(ID))?.headers ?? []).toEqual([]);

    // 再刷新、重新打开：是空的，服务端那一份也被清空了。
    await browser.reload();
    await expect(screen.getByRole('heading', { name: '平台' })).toBeVisible();
    const afterClear = rowOf(screen, LABEL);
    await expect(afterClear).toBeVisible();
    await afterClear.getByRole('button', { name: '编辑' }).click();
    const reopened = screen.getByRole('dialog', { name: `改平台 ${LABEL}` });
    await expect(reopened.getByLabel('头名 1')).toHaveCount(0);
    await expect(reopened.getByRole('button', { name: '增加' })).toBeVisible();
    await reopened.getByRole('button', { name: '取消' }).click();
  } finally {
    await dropPlatform(ID).catch(() => {});
  }
});
