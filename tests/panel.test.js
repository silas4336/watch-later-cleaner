// 面板與刪除流程的離線測試：用最小的假 DOM 跑整份 content.js，不連 YouTube、不安裝套件。
// 假的 ytd-app.resolveCommand 會記下送出的 playlistEditEndpoint，再透過 content.js 包過的 fetch 回傳指定的 status。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.value = ''; }
  append(...kids) {
    for (const k of kids) {
      this.children.push(k);
      // 真的 <select> 預設值是第一個選項
      if (this.tagName === 'select' && this.value === '' && k?.tagName === 'option') this.value = k.value;
    }
  }
  attachShadow() { this.shadowRoot = new El('#shadow-root'); return this.shadowRoot; }
  getElementById(id) {
    const walk = (e) => {
      if (e.id === id) return e;
      for (const c of e.children) if (typeof c === 'object') { const r = walk(c); if (r) return r; }
      return null;
    };
    return walk(this);
  }
  remove() { this.removed = true; }
  click() { this.clicked = true; }
}

const video = (i) => ({
  videoId: `v${i}`, setVideoId: `s${i}`,
  title: { simpleText: `title ${i}` }, shortBylineText: { runs: [{ text: 'ch' }] },
  lengthSeconds: '60', videoInfo: { runs: [{ text: '1 年前' }] }, thumbnailOverlays: [],
});

// 開一個新的「頁面」：n 部影片、指定每次 edit_playlist 的回應、可選的載入下一頁元件
function boot({ n = 5, statuses = [], continuation = false, onEdit = () => {} } = {}) {
  const sent = [];
  const listeners = {};
  const rows = Array.from({ length: n }, (_, i) => Object.assign(new El('ytd-playlist-video-renderer'), { data: video(i), isConnected: true }));
  const body = new El('body');
  const sort = { data: { subMenuItems: [{ title: '手動' }, { title: '新增(新)' }, { title: '新增(舊)', selected: true, serviceEndpoint: {} }] } };
  const page = {
    location: { search: '?list=WL', pathname: '/playlist', reloaded: 0, reload() { this.reloaded++; } },
  };
  const app = {
    resolveCommand(cmd) {
      if (!cmd.playlistEditEndpoint) return; // 載入下一頁：故意什麼都不載入，模擬逾時
      sent.push(cmd.playlistEditEndpoint);
      onEdit(cmd.playlistEditEndpoint, page, sent.length);
      ctx.fetch({ url: 'https://www.youtube.com/youtubei/v1/browse/edit_playlist' });
    },
  };
  const document = {
    body,
    querySelector(sel) {
      if (sel === 'ytd-app') return app;
      if (sel === 'yt-sort-filter-sub-menu-renderer') return sort;
      if (sel === 'ytd-continuation-item-renderer') return continuation ? { data: { continuationEndpoint: {} } } : null;
      return null;
    },
    querySelectorAll(sel) { return sel === 'ytd-playlist-video-renderer' ? rows.filter((r) => !r.removed) : []; },
    createElement: (tag) => new El(tag),
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
  };
  const ctx = vm.createContext({
    document,
    location: page.location,
    sessionStorage: {},
    confirm: () => true,
    console,
    URLSearchParams,
    // 長的等待（載入逾時 30 秒、edit 逾時 60 秒）縮短成幾毫秒；退避 5 秒照真的等，才測得出停止有沒有立刻醒來
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 10000 ? 5 : ms),
    clearTimeout,
    MutationObserver: class { observe() {} disconnect() {} },
    fetch: async () => ({ status: 200, clone: () => ({ json: async () => ({ status: statuses.shift() ?? 'STATUS_SUCCEEDED' }) }) }),
  });
  ctx.window = ctx;
  vm.runInContext(src, ctx);
  const root = body.children[0].shadowRoot;
  const $ = (id) => root.getElementById(id);
  const set = (o) => {
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'boolean') $(k).checked = v; else $(k).value = v;
    }
  };
  const navigate = (search, pathname = '/playlist') => {
    page.location.search = search;
    page.location.pathname = pathname;
    for (const fn of listeners['yt-navigate-finish'] ?? []) fn();
  };
  return { $, set, sent, rows, page, ctx, navigate, status: () => $('st').textContent };
}

test('只在播放清單頁掛上面板，面板狀態列是 aria-live', () => {
  const p = boot();
  assert.equal(p.$('st').role, 'status');
  assert.equal(p.$('st').ariaLive, 'polite');
  assert.equal(p.$('dry').checked, true, '預設是模擬');
  assert.equal(p.$('ask').checked, true, '預設刪除前確認');
});

test('沒設條件不選任何影片', async () => {
  const p = boot();
  await p.$('prev').onclick();
  assert.equal(p.status(), '請至少設定一個條件');
});

test('模擬模式不送出任何移除指令', async () => {
  const p = boot();
  p.set({ oldest: '3', gap: '0' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.equal(p.status(), '完成，模擬 3 部。');
  assert.equal(p.page.location.reloaded, 0);
});

test('實際刪除：分批送出最舊 3 部、清單 ID 正確，完成後重新整理並帶結果訊息', async () => {
  const p = boot();
  p.set({ oldest: '3', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => e.playlistId), ['WL', 'WL']);
  assert.deepEqual(p.sent.flatMap((e) => e.actions.map((a) => a.setVideoId)), ['s0', 's1', 's2']);
  assert.equal(p.page.location.reloaded, 1);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 3 部。');
});

test('刪除途中換到別的清單：停下、不用新網址的清單 ID 送出、不重新整理新頁面', async () => {
  const p = boot({
    // 第一批送出時使用者點到另一份清單
    onEdit: (ep, page, k) => { if (k === 1) p.navigate('?list=OTHER'); },
  });
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => e.playlistId), ['WL'], '只送出第一批，而且是原本的清單');
  assert.equal(p.page.location.reloaded, 0);
  assert.match(p.status(), /^已停止，移除 2 部。（已離開原本的清單/);
  // 另一份清單沒被改過，可以照常預覽
  p.set({ oldest: '1' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 1 部/);
  // 回到改過的清單，要先重新整理
  p.navigate('?list=WL');
  await p.$('prev').onclick();
  assert.equal(p.status(), '錯誤：清單剛被修改過，請先重新整理頁面再操作');
});

test('同一份清單內的導覽事件不會讓刪除停下', async () => {
  const p = boot({ onEdit: (ep, page, k) => { if (k === 1) p.navigate('?list=WL'); } });
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
});

test('失敗退避等待中按停止會立刻停下，不必等完 5 秒', async () => {
  const p = boot({
    statuses: ['STATUS_FAILED'],
    onEdit: () => setTimeout(() => p.$('stop').onclick(), 50),
  });
  p.set({ oldest: '2', size: '2', gap: '0', dry: false, ask: false });
  const t0 = Date.now();
  await p.$('del').onclick();
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, `花了 ${ms} ms`);
  assert.equal(p.sent.length, 1, '停下後不重試');
  assert.equal(p.status(), '已停止，移除 0 部。');
  assert.equal(p.page.location.reloaded, 0);
});

test('失敗後重試同一批，成功後繼續', async () => {
  const p = boot({ statuses: ['STATUS_FAILED', 'STATUS_SUCCEEDED'] });
  p.set({ oldest: '1', gap: '0', dry: false, ask: false });
  // 退避至少 5 秒，這個測試會真的等
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.deepEqual(p.sent[0], p.sent[1]);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 1 部。');
});

test('清單沒有載入完整時，預覽結果會註明只含已載入的部分', async () => {
  const p = boot({ continuation: true });
  p.set({ watch: 'unseen' });
  await p.$('prev').onclick();
  assert.match(p.status(), /^已載入 5 部，符合 5 部（紅框），其中有看過 0 部。注意：清單沒有載入完整/);
  // 只要最舊 N 部而且已經夠了，就不算沒載入完整
  p.set({ watch: 'any', oldest: '3' });
  await p.$('prev').onclick();
  assert.doesNotMatch(p.status(), /注意/);
});

test('數字欄位填錯時不載入也不刪除', async () => {
  const p = boot();
  p.set({ oldest: '3', size: '-1', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.status(), '錯誤：「每批刪幾部」要填 0 以上的整數，或留白');
  assert.equal(p.sent.length, 0);
});
