// 視覺回歸測試共用：把 YouTube 播放清單網址接到假頁（tests/visual/fixture.html），
// 其他所有對外請求一律擋掉，測試不會連到真的 YouTube 或任何網站。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixture.html'), 'utf8');
const PLAYLIST_URL = 'https://www.youtube.com/playlist?list=WL';

// 換排序的回應帶新的清單內容，和假頁的影片編號一致（見 fixture.html）；排序代號 1 是最新在前，其他照最舊在前
const contents = (order, url) => {
  const total = Math.max(12, Number(new URL(url).searchParams.get('n')) || 0);
  const ids = Array.from({ length: Math.min(100, total) }, (_, i) => (order === 1 ? total - 1 - i : i));
  return ids.map((i) => ({ playlistVideoRenderer: { videoId: `vid${i}`, setVideoId: `set${i}` } }));
};

// target 是 page 或 browser context；回傳收到的刪除請求內容
async function routeYouTube(target) {
  const edits = [];
  await target.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('https://www.youtube.com/playlist')) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: FIXTURE });
    }
    if (url.includes('/youtubei/v1/browse/edit_playlist')) {
      const req = JSON.parse(route.request().postData() || '{}');
      const sort = req.actions?.find((a) => a.action === 'ACTION_SET_PLAYLIST_VIDEO_ORDER');
      if (!sort) edits.push(req);
      const body = { status: 'STATUS_SUCCEEDED', ...(sort && { contents: contents(sort.playlistVideoOrder, route.request().frame().url()) }) };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.abort();
  });
  return edits;
}

// 不載入擴充功能，直接把腳本放進假頁（擴充功能也是在頁面環境 world: MAIN 執行，效果相同）。
// 時機照 manifest：account.js 在頁面自己的腳本之前（重新整理後也會再跑），content.js 等頁面載入完
async function openPanel(page, query = '') {
  const edits = await routeYouTube(page);
  await page.addInitScript({ path: path.join(ROOT, 'account.js') });
  await page.goto(PLAYLIST_URL + query);
  await inject(page);
  return edits;
}
async function inject(page) {
  await page.addScriptTag({ path: path.join(ROOT, 'content.js') });
  await page.locator('details.p').waitFor();
}

module.exports = { ROOT, PLAYLIST_URL, routeYouTube, openPanel, inject };
