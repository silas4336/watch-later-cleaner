// 視覺回歸測試共用：把 YouTube 播放清單網址接到假頁（tests/visual/fixture.html），
// 其他所有對外請求一律擋掉，測試不會連到真的 YouTube 或任何網站。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixture.html'), 'utf8');
const PLAYLIST_URL = 'https://www.youtube.com/playlist?list=WL';

// target 是 page 或 browser context；回傳收到的刪除請求內容
async function routeYouTube(target) {
  const edits = [];
  await target.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('https://www.youtube.com/playlist')) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FIXTURE });
    }
    if (url.includes('/youtubei/v1/browse/edit_playlist')) {
      edits.push(JSON.parse(route.request().postData() || '{}'));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'STATUS_SUCCEEDED' }) });
    }
    return route.abort();
  });
  return edits;
}

// 不載入擴充功能，直接把 content.js 放進假頁（擴充功能也是在頁面環境 world: MAIN 執行，效果相同）
async function openPanel(page, query = '') {
  const edits = await routeYouTube(page);
  await page.goto(PLAYLIST_URL + query);
  await inject(page);
  return edits;
}
async function inject(page) {
  await page.addScriptTag({ path: path.join(ROOT, 'content.js') });
  await page.locator('details.p').waitFor();
}

module.exports = { ROOT, PLAYLIST_URL, routeYouTube, openPanel, inject };
