// 視覺回歸與實際瀏覽器行為測試（需要 @playwright/test 與 Chromium，見 README「開發」）。
// 第一次執行或刻意改了外觀後，用 npm run test:visual:update 重拍基準截圖，看過差異再 commit。
const { test, expect } = require('@playwright/test');
const { openPanel, inject } = require('./helpers');

const panel = (page) => page.locator('details.p');
const status = (page) => page.getByRole('status');

test('面板：預設展開', async ({ page }) => {
  await openPanel(page);
  await expect(panel(page)).toHaveAttribute('open', '');
  await expect(panel(page)).toHaveScreenshot('panel-default.png');
});

test('整頁：面板在右下角', async ({ page }) => {
  await openPanel(page);
  await expect(page).toHaveScreenshot('page-default.png');
});

test('每個欄位都能用畫面上的文字找到（可讀名稱）', async ({ page }) => {
  await openPanel(page);
  for (const name of ['刪除最舊 N 部', '保留最新 N 部', '觀看狀態', '發布超過 N 天', '長度小於 N 分鐘', '長度大於 N 分鐘',
    '標題／頻道含', '排除（保留）含', '只選無法播放的影片', '每批刪幾部', '每批間隔（秒）', '模擬（不實際刪除）', '刪除前跳出確認']) {
    await expect(page.getByLabel(name)).toHaveCount(1);
  }
  for (const name of ['預覽', '匯出 CSV', '刪除符合的', '停止']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(1);
  }
  await expect(page.getByRole('button', { name: '停止' })).toHaveAttribute('aria-disabled', 'true');
});

test('預覽：最舊 3 部加紅框', async ({ page }) => {
  await openPanel(page);
  await page.getByLabel('刪除最舊 N 部').fill('3');
  await page.getByRole('button', { name: '預覽' }).click();
  await expect(status(page)).toContainText('符合 3 部');
  await expect(page).toHaveScreenshot('preview-oldest-3.png');
});

// 排序：假頁和 YouTube 一樣，收到和目前相同的排序時不重新載入
for (const [name, query] of [['讀不到排序標籤、清單本來就是最舊在前', '&chip=none'], ['清單是最新在前', '&sort=1']]) {
  test(`預覽最舊 2 部：${name}`, async ({ page }) => {
    await openPanel(page, query);
    await page.getByLabel('刪除最舊 N 部').fill('2');
    await page.getByRole('button', { name: '預覽' }).click();
    await expect(status(page)).toContainText('符合 2 部', { timeout: 20000 });
    const marked = await page.locator('ytd-playlist-video-renderer').evaluateAll((els) => els.filter((e) => e.style.outline).map((e) => e.data.setVideoId));
    expect(marked).toEqual(['set0', 'set1']);
  });
}

test('填錯欄位：紅框、取得焦點、狀態列說明', async ({ page }) => {
  await openPanel(page);
  const keep = page.getByLabel('保留最新 N 部');
  await keep.fill('-5');
  await page.getByRole('button', { name: '預覽' }).click();
  await expect(status(page)).toContainText('「保留最新 N 部」要填 0 以上的整數');
  await expect(keep).toBeFocused();
  await expect(keep).toHaveAttribute('aria-invalid', 'true');
  await expect(panel(page)).toHaveScreenshot('panel-invalid.png');
});

test('鍵盤：Tab 移到按鈕時看得到焦點框', async ({ page }) => {
  await openPanel(page);
  await page.getByRole('button', { name: '預覽' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: '匯出 CSV' })).toBeFocused();
  await expect(panel(page)).toHaveScreenshot('panel-focus-csv.png');
});

test('在欄位裡打 / 不會被頁面的快捷鍵搶走', async ({ page }) => {
  await openPanel(page);
  const kw = page.getByLabel('標題／頻道含');
  await kw.click();
  await page.keyboard.type('a/b');
  await expect(kw).toHaveValue('a/b');
  await expect(kw).toBeFocused();
  expect(await page.evaluate(() => window.__keys)).toEqual([]);
  // 對照：在面板外按 / 頁面照常收到
  await page.locator('h1').click();
  await page.keyboard.press('/');
  await expect(page.locator('#search')).toBeFocused();
});

test('只填「排除（保留）含」：不選影片並提示', async ({ page }) => {
  await openPanel(page);
  await page.getByLabel('排除（保留）含').fill('music');
  await page.getByRole('button', { name: '預覽' }).click();
  await expect(status(page)).toHaveText('「排除（保留）含」只會保護影片，請再設定至少一個選取條件');
});

test('模擬刪除：不送出，說明要取消勾選', async ({ page }) => {
  const edits = await openPanel(page);
  await page.getByLabel('刪除最舊 N 部').fill('2');
  await page.getByRole('button', { name: '刪除符合的' }).click();
  await expect(status(page)).toContainText('完成，模擬 2 部。沒有實際刪除');
  expect(edits).toEqual([]);
  await expect(panel(page)).toHaveScreenshot('panel-dry-run.png');
});

test('實際刪除：確認後送出選中的影片，重新整理後顯示結果', async ({ page }) => {
  const edits = await openPanel(page);
  await page.getByLabel('刪除最舊 N 部').fill('2');
  await page.getByLabel('每批間隔（秒）').fill('0');
  await page.getByLabel('模擬（不實際刪除）').uncheck();
  page.once('dialog', (d) => d.accept());
  const reloaded = page.waitForEvent('load');
  await page.getByRole('button', { name: '刪除符合的' }).click();
  await reloaded;
  await inject(page);
  await expect(status(page)).toHaveText('完成，移除 2 部。（頁面已重新整理，上方總數為最新）');
  expect(edits).toEqual([{ playlistId: 'WL', actions: [
    { setVideoId: 'set0', action: 'ACTION_REMOVE_VIDEO' },
    { setVideoId: 'set1', action: 'ACTION_REMOVE_VIDEO' },
  ] }]);
});

test('確認框按取消：不刪', async ({ page }) => {
  const edits = await openPanel(page);
  await page.getByLabel('刪除最舊 N 部').fill('2');
  await page.getByLabel('模擬（不實際刪除）').uncheck();
  page.once('dialog', (d) => d.dismiss());
  await page.getByRole('button', { name: '刪除符合的' }).click();
  await expect(status(page)).toHaveText('已取消，沒有刪除任何影片。');
  expect(edits).toEqual([]);
});

test('收起後重新整理仍是收起的', async ({ page }) => {
  await openPanel(page);
  await page.getByText('稍後觀看清理', { exact: true }).click();
  await expect(panel(page)).not.toHaveAttribute('open', '');
  await page.reload();
  await inject(page);
  await expect(panel(page)).not.toHaveAttribute('open', '');
  await expect(page).toHaveScreenshot('page-collapsed.png');
});

test.describe('窄視窗（WCAG 1.4.10）', () => {
  test.use({ viewport: { width: 320, height: 640 } });
  test('面板不超出畫面', async ({ page }) => {
    await openPanel(page);
    const box = await panel(page).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    await expect(page).toHaveScreenshot('page-narrow.png');
  });
});

test('超長清單（3000 部）：續載到底並在時限內篩完', async ({ page }) => {
  test.setTimeout(180000);
  await openPanel(page, '&n=3000');
  await page.getByLabel('保留最新 N 部').fill('100');
  const t0 = Date.now();
  await page.getByRole('button', { name: '預覽' }).click();
  await expect(status(page)).toContainText('已載入 3000 部，符合 2900 部', { timeout: 150000 });
  test.info().annotations.push({ type: '耗時', description: `${Date.now() - t0} 毫秒` });
  await expect(status(page)).not.toContainText('注意');
});

test('執行中切到別的頁面：停下來，不重新整理', async ({ page }) => {
  const edits = await openPanel(page, '&n=600');
  await page.getByLabel('觀看狀態').selectOption('unseen');
  await page.getByLabel('每批刪幾部').fill('10');
  await page.getByLabel('每批間隔（秒）').fill('1');
  await page.getByLabel('模擬（不實際刪除）').uncheck();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: '刪除符合的' }).click();
  await expect(status(page)).toContainText('已移除 10 /', { timeout: 30000 });
  let reloaded = false;
  page.on('load', () => { reloaded = true; });
  // YouTube 換頁時先發 yt-navigate-start，網址接著換掉
  await page.evaluate(() => {
    document.dispatchEvent(new Event('yt-navigate-start'));
    history.pushState({}, '', '/watch?v=abc');
  });
  await expect(status(page)).toContainText('已停止', { timeout: 10000 });
  await page.waitForTimeout(1500);
  expect(reloaded).toBe(false);
  expect(new Set(edits.map((e) => e.playlistId))).toEqual(new Set(['WL']));
});
