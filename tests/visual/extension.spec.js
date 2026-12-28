// 用真的「載入未封裝項目」方式載入擴充功能，確認 manifest 有效、內容腳本會在播放清單頁注入面板。
// 擴充功能要用 Playwright 內建的 Chromium（channel: 'chromium'），Google Chrome 正式版不接受命令列載入擴充功能。
const { test, expect, chromium } = require('@playwright/test');
const { ROOT, PLAYLIST_URL, routeYouTube } = require('./helpers');

test('以擴充功能載入：播放清單頁出現面板', async () => {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`],
  });
  try {
    await routeYouTube(context);
    const page = await context.newPage();
    await page.goto(PLAYLIST_URL);
    await expect(page.locator('details.p')).toBeVisible();
    await expect(page.getByRole('button', { name: '預覽' })).toBeVisible();
  } finally {
    await context.close();
  }
});
