// 面板與刪除流程的離線測試：用最小的假 DOM 跑整份 content.js，不連 YouTube、不安裝套件。
// 假的 ytd-app.resolveCommand 會記下送出的 playlistEditEndpoint，再透過 content.js 包過的 fetch 回傳指定的 status。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

// 照 manifest 的順序與時機執行：document_start 的先跑，其他的等頁面載入完
const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8')).content_scripts;
const srcAt = (start) => scripts.filter((c) => (c.run_at === 'document_start') === start).flatMap((c) => c.js)
  .map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));

class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.style = {}; this.value = ''; this.attrs = {}; this.listeners = {}; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  getAttribute(n) { return this.attrs[n] ?? null; }
  removeAttribute(n) { delete this.attrs[n]; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  focus() { this.focused = (this.focused ?? 0) + 1; }
  // 只支援用標籤名稱找
  querySelector(tag) { return all(this).find((e) => e.tagName === tag) ?? null; }
  // 只支援 content.js 用到的寫法：標籤、標籤[type=…]，逗號分隔
  matches(sel) {
    return sel.split(',').some((part) => {
      const m = part.trim().match(/^(\w+)(?:\[type=(\w+)\])?$/);
      return m && this.tagName === m[1] && (!m[2] || this.type === m[2]);
    });
  }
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
  // 只支援「在不在隱藏的舊頁面裡」和「在不在舊版的影片元件裡」
  closest(sel) {
    if (sel === 'ytd-playlist-video-renderer') return this.inRow ?? null;
    assert.equal(sel, 'ytd-page-manager > [hidden]');
    return this.inHiddenPage ? this : null;
  }
}

const all = (root) => root.children.filter((c) => c instanceof El).flatMap((c) => [c, ...all(c)]);

// playlistId 傳 null 是資料裡沒有這個欄位
const video = (i, playlistId = 'WL') => ({
  ...(playlistId && { navigationEndpoint: { watchEndpoint: { videoId: `v${i}`, playlistId } } }),
  videoId: `v${i}`, setVideoId: `s${i}`,
  title: { simpleText: `title ${i}` }, shortBylineText: { runs: [{ text: 'ch' }] },
  lengthSeconds: '60', videoInfo: { runs: [{ text: '1 年前' }] }, thumbnailOverlays: [],
});

const makeRow = (data, inHiddenPage = false) => Object.assign(new El('ytd-playlist-video-renderer'), { data, isConnected: true, inHiddenPage });

// 開一個新的「頁面」：n 部影片、指定每次 edit_playlist 的回應、可選的載入下一頁元件
// sortIdx：隱藏的排序資料說目前選的是第幾項（可能過期）；chip：畫面上的排序標籤，null 是沒有 chip 的舊版面
const SORT_TITLES = ['手動', '新增日期（最新）', '新增日期（最舊）', '最熱門', '發布日期（最新）', '發布日期（最舊）'];
// 同一個瀏覽器的分頁共用 localStorage 與 Web Locks；測多分頁時把同一個 browser 傳給兩次 boot
const newBrowser = () => {
  const store = new Map(), held = new Set(), tabs = [];
  // 改了 localStorage 會通知其他分頁（這裡連自己也通知，不影響結果）
  const notify = () => setTimeout(() => tabs.forEach((fire) => fire('storage')), 0);
  return {
    store, tabs,
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); notify(); }, removeItem: (k) => { store.delete(k); notify(); } },
    locks: {
      // 分頁被關掉：瀏覽器放開它的鎖
      release: () => held.clear(),
      async request(name, { ifAvailable }, fn) {
        assert.equal(ifAvailable, true, '不排隊等別的分頁');
        if (held.has(name)) return fn(null);
        held.add(name);
        try { return await fn({ name }); } finally { held.delete(name); }
      },
    },
  };
};
// 排序的代號（其他專案從真的帳號擷取到的：0 手動、1 最新、2 最舊；後面三個是編的）
const setOrder = (title) => ({ action: 'ACTION_SET_PLAYLIST_VIDEO_ORDER', playlistVideoOrder: SORT_TITLES.indexOf(title) });
function boot({ n = 5, statuses = [], https = [], continuation = false, onEdit = () => {}, sortIdx = 2, sortTitles = SORT_TITLES, chip = sortTitles[sortIdx], onSort = () => {}, onLoad = () => {}, noReply = [], reply, headers = {}, how = 'request', hasApp = true, browser = newBrowser(), fast = false, account = 'A||', age = 0, sentAt = 0, loading = false, browse, staleNext, patience = 5, session = {} } = {}) {
  // loading：頁面還在載入，只跑了 document_start 的腳本；之後呼叫 idle() 才跑其他的
  // age：腳本執行時這一頁已經開了多久（毫秒）；sentAt：開了多久之後才送出頁面請求（前面有轉址）
  // account：這個分頁載入時登入的帳號（ytcfg 的 DATASYNC_ID），之後可以改 page.account；null 是頁面沒有 ytcfg
  // browse()：載入清單（不是修改）的請求的回應內容
  // onSort／onLoad：模擬 YouTube 換排序、載入下一頁時怎麼改 rows；noReply：第幾次 edit_playlist 沒有回應；headers：第幾次回應帶的標頭
  // reply(ep, k)：第 k 次 edit_playlist 的回應內容（可以是 Promise）；how：頁面用哪種寫法呼叫 fetch
  // 真的分頁不會在同一毫秒內接連開好；載入時間只準到 1 毫秒左右，隔開才分得出先後
  for (const t = performance.now(); performance.now() - t < 2;);
  const seenByServer = [], fetchErrors = [], replies = [], waits = [];
  const EDIT_URL = 'https://www.youtube.com/youtubei/v1/browse/edit_playlist?prettyPrint=false&reply=';
  // 像 YouTube 一樣用頁面上的 fetch 送出；answer 傳回回應內容與 HTTP 狀態
  const post = (payload, answer) => {
    const url = EDIT_URL + (replies.push(answer) - 1), json = JSON.stringify(payload);
    if (how === 'string') return ctx.fetch(url, { method: 'POST', body: json });
    if (how === 'bytes') return ctx.fetch(url, { method: 'POST', body: new TextEncoder().encode(json) });
    const body = { request: json, gzip: zlib.gzipSync(json), garbage: '???' }[how];
    return ctx.fetch(new Request(url, { method: 'POST', body }));
  };
  // 假的 YouTube 伺服器
  const server = async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/youtubei/v1/browse') return new Response(JSON.stringify(await browse()));
    const raw = Buffer.from(await req.arrayBuffer());
    if (how !== 'garbage') seenByServer.push(JSON.parse(how === 'gzip' ? zlib.gunzipSync(raw) : raw));
    const { body, status = 200, headers } = await replies[new URL(req.url).searchParams.get('reply')]();
    return new Response(JSON.stringify(body), { status, headers });
  };
  const sent = [];
  const listeners = {}, observers = new Set();
  const fire = (type) => (listeners[type] ?? []).slice().forEach((fn) => fn({}));
  const rows = Array.from({ length: n }, (_, i) => makeRow(video(i)));
  const body = new El('body');
  const chips = [chip].flat().filter(Boolean).map((t) => Object.assign(new El('chip-view-model'), { textContent: t }));
  const sort = { data: { subMenuItems: sortTitles.map((title, i) => ({ title, selected: i === sortIdx, serviceEndpoint: { sortTo: i, playlistEditEndpoint: { playlistId: 'WL', actions: [setOrder(title)] } } })) }, closest: () => null };
  const sorts = [sort], links = [];
  const next = { data: { continuationEndpoint: { loadMore: true } }, closest: () => null };
  const page = {
    location: { search: '?list=WL', pathname: '/playlist', reloaded: 0, reload() { this.reloaded++; } },
    account,
  };
  const app = {
    resolveCommand(cmd) {
      // 換排序與載入下一頁預設什麼都不做，模擬逾時
      if (cmd.loadMore) return onLoad(rows, page, cmd);
      if ('sortTo' in cmd) {
        // 換排序是一份新的回應，「載入更多」的指令也跟著換；staleNext 是測它比影片晚換的情況
        const fresh = () => { next.data = { continuationEndpoint: { loadMore: true, sortTo: cmd.sortTo } }; };
        if (staleNext) staleNext(fresh); else fresh();
        return onSort(rows, page, sortTitles[cmd.sortTo]);
      }
      sent.push(cmd.playlistEditEndpoint);
      onEdit(cmd.playlistEditEndpoint, page, sent.length);
      const k = sent.length;
      post(cmd.playlistEditEndpoint, async () => {
        if (noReply.includes(k)) return new Promise(() => {});
        const status = https.shift() ?? 200;
        return { status, headers: headers[k], body: reply ? await reply(cmd.playlistEditEndpoint, k) : { status: statuses.shift() ?? 'STATUS_SUCCEEDED' } };
      }).catch((e) => fetchErrors.push(e));
    },
  };
  const document = {
    body,
    querySelector(sel) {
      if (sel === 'ytd-app') return hasApp ? app : null;
      return this.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll(sel) {
      if (sel === 'ytd-playlist-video-renderer') return rows.filter((r) => !r.removed);
      if (sel === 'yt-sort-filter-sub-menu-renderer') return sorts;
      // 影片連結；lockup 是在新版元件 yt-lockup-view-model 裡的
      if (sel === 'ytd-browse a[href*="index="]') return links.filter((a) => a.href.includes('index='));
      if (sel === 'ytd-browse yt-lockup-view-model a[href*="index="]') return links.filter((a) => a.lockup && a.href.includes('index='));
      if (sel === 'chip-bar-view-model chip-view-model') return chips;
      if (sel === 'ytd-continuation-item-renderer') return (typeof continuation === 'function' ? continuation() : continuation) ? [next] : [];
      return [];
    },
    createElement: (tag) => new El(tag),
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
  };
  const ctx = vm.createContext({
    document,
    location: page.location,
    get ytcfg() { return page.account === null ? undefined : { get: (k) => (k === 'DATASYNC_ID' ? page.account : undefined) }; },
    navigation: { addEventListener(type, fn) { (listeners[type] ??= []).push(fn); } },
    sessionStorage: session,
    localStorage: browser.localStorage,
    navigator: { locks: browser.locks },
    // 每次 boot 都是剛開的頁面
    performance: { now: ((t0) => () => performance.now() - t0 + age)(performance.now()), getEntriesByType: () => [{ requestStart: sentAt, fetchStart: sentAt }] },
    confirm: () => true,
    console,
    URL, URLSearchParams,
    Request, Response, ReadableStream, DecompressionStream,
    // 長的等待縮短：edit 逾時 60 秒變 100 毫秒（回應都在這之前到才算準時），其他（載入逾時 30 秒等）變幾毫秒；退避 5 秒照真的等，才測得出停止有沒有立刻醒來；fast 連退避也縮短（隨機情境用）
    // 4 秒是換排序後「YouTube 有沒有理會」的等待，也要縮短；patience 是縮短成幾毫秒，假伺服器的回應比較慢時調大
    setTimeout: (fn, ms) => waits.push(ms) && setTimeout(fn, ms === 60000 ? 100 : ms >= 10000 || ms === 4000 || fast ? Math.min(ms, patience) : ms),
    clearTimeout,
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] ?? []).filter((f) => f !== fn); },
    MutationObserver: class { constructor(fn) { this.fn = fn; } observe() { observers.add(this.fn); } disconnect() { observers.delete(this.fn); } },
    fetch: server,
  });
  ctx.window = ctx;
  browser.tabs.push(fire);
  srcAt(true).forEach((s) => vm.runInContext(s, ctx));
  const idle = () => srcAt(false).forEach((s) => vm.runInContext(s, ctx));
  // 頁面又解析出一段 HTML；只有測「還在載入」的頁面才用
  const mutate = () => [...observers].forEach((fn) => fn());
  if (loading) return { idle, mutate, page };
  idle();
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
    // 導覽完成時畫面上的影片也換成新清單的
    const list = new URLSearchParams(search).get('list');
    if (pathname === '/playlist') rows.forEach((r) => { if (r.data) r.data.navigationEndpoint = { watchEndpoint: { videoId: r.data.videoId, playlistId: list } }; });
    for (const fn of listeners['yt-navigate-finish'] ?? []) fn();
  };
  // 使用者自己在同一個分頁用 YouTube 的選單修改清單
  const userEdit = (payload, body) => post(payload, async () => ({ body: await body }));
  // waits：content.js 要求過的等待毫秒數（縮短前）
  // 使用者點了頁面上的東西（例如 YouTube 自己的排序選單）
  const pageClick = () => { for (const fn of listeners.click ?? []) fn({ isTrusted: true, target: body }); };
  // 上一頁／下一頁：瀏覽器先發 navigate（網址還是舊的），再換網址，影片之後才由 YouTube 換掉
  const back = (search) => { for (const fn of listeners.navigate ?? []) fn({ navigationType: 'traverse' }); page.location.search = search; };
  return { host: body.children[0], root, sorts, links, mutate, next, back, pageClick, userEdit, waits, seenByServer, fetchErrors, $, set, sent, rows, chips, page, ctx, navigate, status: () => $('st').textContent };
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
  assert.match(p.status(), /^完成，模擬 3 部。/);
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
  assert.equal(p.status(), '錯誤：這個分頁打開之後，這份清單被修改過，畫面上的影片可能是舊的。請重新整理頁面再操作');
});

test('換到別份清單時清掉上一份的紅框；點進影片再回同一份清單時保留', async () => {
  const p = boot();
  const marked = () => p.rows.filter((r) => r.style.outline).length;
  p.set({ oldest: '2' });
  await p.$('prev').onclick();
  assert.equal(marked(), 2);
  p.navigate('?v=v0&list=WL', '/watch');
  p.navigate('?list=WL');
  assert.equal(marked(), 2);
  p.navigate('?list=OTHER');
  assert.equal(marked(), 0);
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

// ---- 第二輪複查：停止、切走、排序、權限與空清單的邊界
test('換排序逾時（清單沒換掉）：不能照舊順序當成「最舊在前」去刪', async () => {
  const p = boot({ sortIdx: 0 });
  p.set({ oldest: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：.*排序/);
  // 下一次仍要重新切換排序，不能以為已經是最舊在前
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
});

test('載入途中按停止：不刪除，並說明已停止', async () => {
  const p = boot({ continuation: true });
  p.set({ watch: 'unseen', gap: '0', dry: false, ask: false });
  const pr = p.$('del').onclick();
  p.$('stop').onclick();
  await pr;
  assert.equal(p.sent.length, 0);
  assert.equal(p.status(), '已停止，沒有刪除任何影片。');
});

test('預覽途中按停止：結果註明沒有載入完整', async () => {
  const p = boot({ continuation: true });
  p.set({ watch: 'unseen' });
  const pr = p.$('prev').onclick();
  p.$('stop').onclick();
  await pr;
  assert.match(p.status(), /注意：清單沒有載入完整/);
});

test('刪除途中點進清單裡的影片（/watch?list=WL）：視為離開清單，停下', async () => {
  const p = boot({ onEdit: (ep, page, k) => { if (k === 1) p.navigate('?v=v9&list=WL', '/watch'); } });
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.equal(p.page.location.reloaded, 0);
  assert.match(p.status(), /^已停止，移除 2 部。（已離開原本的清單/);
});

test('網址已換成別的清單但導覽事件還沒到：下一批不送出', async () => {
  const p = boot({ onEdit: (ep, page, k) => { if (k === 1) page.location.search = '?list=OTHER'; } });
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => e.playlistId), ['WL']);
  assert.equal(p.page.location.reloaded, 0);
});

test('沒有權限（HTTP 403）：不退避重試，直接報錯', async () => {
  const p = boot({ https: [403], statuses: ['STATUS_FAILED'] });
  p.set({ oldest: '1', gap: '0', dry: false, ask: false });
  const t0 = Date.now();
  await p.$('del').onclick();
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(p.sent.length, 1);
  assert.match(p.status(), /^錯誤：.*權限/);
});

test('沒在執行時按停止：不顯示「停止中」', () => {
  const p = boot();
  p.$('stop').onclick();
  assert.equal(p.status(), '目前沒有進行中的動作');
});

test('刪除進行中再按刪除或預覽：不重入，只送出原本的批次', async () => {
  let again;
  const p = boot({ onEdit: (ep, page, k) => { if (k === 1) again = Promise.all([p.$('del').onclick(), p.$('prev').onclick()]); } });
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  await again;
  assert.deepEqual(p.sent.flatMap((e) => e.actions.map((a) => a.setVideoId)), ['s0', 's1', 's2', 's3']);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
});

test('空清單：符合 0 部，不送出也不重新整理', async () => {
  const p = boot({ n: 0 });
  p.set({ oldest: '3', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.equal(p.page.location.reloaded, 0);
  assert.match(p.status(), /符合 0 部/);
});

// ---- 第四輪複查：會刪到別部影片的情境
const ids = (p) => p.sent.flatMap((e) => e.actions.map((a) => a.setVideoId));
// 整份清單換掉（換排序時 YouTube 的行為）
const refill = (rows, order) => rows.splice(0, rows.length, ...order.map((i) => makeRow(video(i))));
const REAL = { gap: '0', dry: false, ask: false };

test('刪除途中清單元件被重用成別的影片：仍只刪確認時選中的那些', async () => {
  const p = boot({ onEdit: (ep, page, k) => { if (k === 1) p.rows.forEach((r, i) => { r.data = video(100 + i); }); } });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1', 's2', 's3']);
});

test('載入途中使用者把排序換成最新在前：不刪', async () => {
  const p = boot({ continuation: true, onLoad: (rows) => refill(rows, [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]) });
  p.set({ ...REAL, oldest: '8' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：清單順序/);
});

test('上次切成最舊在前之後，使用者又換成最新在前（沒有導覽事件）：重新切換排序才刪', async () => {
  let sorts = 0;
  const p = boot({ sortIdx: 1, onSort: (rows) => { sorts++; refill(rows, [0, 1, 2, 3, 4]); } });
  refill(p.rows, [4, 3, 2, 1, 0]);
  p.set({ ...REAL, oldest: '2' });
  await p.$('prev').onclick();
  await p.$('prev').onclick();
  assert.equal(sorts, 1, '順序沒變就不必再切');
  refill(p.rows, [4, 3, 2, 1, 0]);
  await p.$('del').onclick();
  assert.equal(sorts, 2);
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('換排序時元件沿用、只換內容：也認得出清單已經換了', async () => {
  const p = boot({ sortIdx: 1, onSort: (rows) => rows.forEach((r, i) => { r.data = video(i); }) });
  p.rows.forEach((r, i) => { r.data = video(4 - i); });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('換排序途中舊清單先清空：等新清單出現才算換好', async () => {
  const p = boot({ sortIdx: 1, onSort: (rows) => {
    rows.forEach((r) => { r.isConnected = false; });
    rows.length = 0;
    setTimeout(() => refill(rows, [0, 1, 2, 3, 4]), 1);
  } });
  refill(p.rows, [4, 3, 2, 1, 0]);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('影片還沒顯示就按刪除，之後才以最新在前載入：不刪', async () => {
  const p = boot({ n: 0, sortIdx: 1, continuation: true, onLoad: (rows) => refill(rows, [4, 3, 2, 1, 0]) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：清單順序/);
});

test('隱藏的舊頁面裡還留著別份清單的影片：不列入計算', async () => {
  const p = boot();
  for (let i = 0; i < 5; i++) p.rows.push(makeRow(video(50 + i), true));
  p.set({ ...REAL, keep: '5' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), [], '這份清單只有 5 部，保留最新 5 部就不該刪任何一部');
  p.rows.unshift(makeRow(video(90), true));
  p.set({ keep: '', oldest: '1' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0']);
});

test('網址已換到新清單、畫面還是舊清單的影片：不拿舊影片的 ID 去刪新清單', async () => {
  const p = boot();
  p.rows.forEach((r, i) => { r.data = video(i, 'OLD'); });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：.*別份清單/);
  p.rows.forEach((r, i) => { r.data = video(i, 'WL'); });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('以模擬開始，載入途中取消勾選模擬：這次仍是模擬', async () => {
  const p = boot({ continuation: true, onLoad: () => p.set({ dry: false, ask: false }) });
  p.set({ gap: '0', watch: 'unseen' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^完成，模擬 5 部。.*注意：清單沒有載入完整，結果只含已載入的部分。$/);
});

test('以「刪除前確認」開始，載入途中取消勾選：這次仍要確認', async () => {
  const p = boot({ continuation: true, onLoad: () => p.set({ ask: false }) });
  let asked = 0;
  p.ctx.confirm = () => { asked++; return false; };
  p.set({ gap: '0', watch: 'unseen', dry: false });
  await p.$('del').onclick();
  assert.equal(asked, 1);
  assert.deepEqual(ids(p), []);
});

test('先後在兩份清單刪到一半離開：回到任何一份都要先重新整理', async () => {
  const p = boot({ onEdit: (ep) => p.navigate(ep.playlistId === 'WL' ? '?list=B' : '?list=WL') });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => e.playlistId), ['WL', 'B']);
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.equal(p.status(), '錯誤：這個分頁打開之後，這份清單被修改過，畫面上的影片可能是舊的。請重新整理頁面再操作');
});

test('送出後沒有回應就按停止：伺服器可能已經刪了，要重新整理才能再選', async () => {
  const p = boot({ noReply: [1], onEdit: () => setTimeout(() => p.$('stop').onclick(), 50) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.equal(p.page.location.reloaded, 1);
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
});

test('最舊的那一部還沒有資料：佔一個名額，不往後多刪一部', async () => {
  const p = boot();
  p.rows[0].data = undefined;
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s1']);
});

test('保留最新 N 部：沒有資料的元件不算在保留的名額裡', async () => {
  const p = boot();
  p.rows[4].data = undefined;
  p.set({ ...REAL, keep: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('超長清單 5000 部：每一部只送一次、保留的最新 100 部不會送出；停止後不再送', async () => {
  const p = boot({ n: 5000 });
  p.set({ ...REAL, keep: '100', size: '200' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), Array.from({ length: 4900 }, (_, i) => `s${i}`));
  const q = boot({ n: 5000, onEdit: (ep, page, k) => { if (k === 3) { q.$('stop').onclick(); q.$('del').onclick(); q.$('stop').onclick(); } } });
  q.set({ ...REAL, keep: '100', size: '200' });
  await q.$('del').onclick();
  assert.equal(q.sent.length, 3);
  assert.equal(q.ctx.sessionStorage.wlCleanerMsg, '已停止，移除 600 部。');
});

test('載入途中按停止後再次操作：狀態機恢復正常，不會卡在停止或忙碌狀態', async () => {
  let stopOnce = true;
  const p = boot({
    continuation: true,
    onLoad: () => { if (stopOnce) { stopOnce = false; p.$('stop').onclick(); } },
  });
  p.set({ ...REAL, watch: 'unseen' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.equal(p.status(), '已停止，沒有刪除任何影片。');
  // 再次執行（這次改選最舊 2 部，不需續載）：應正常執行完成
  p.set({ watch: 'any', oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
});

test('DOM 缺少 ytd-app 元件時回報明確錯誤且釋放忙碌狀態', async () => {
  const p = boot({ hasApp: false });
  p.set({ oldest: '2' });
  await p.$('prev').onclick();
  assert.equal(p.status(), '錯誤：找不到 YouTube 頁面元件，請重新整理後再試');
  // 確認 busy 已釋放，再按一次不會卡在「上一個動作還在進行」
  await p.$('prev').onclick();
  assert.equal(p.status(), '錯誤：找不到 YouTube 頁面元件，請重新整理後再試');
});

test('每批間隔設很長（200 秒）時，第一次失敗仍會重試', async () => {
  const p = boot({ statuses: ['STATUS_FAILED', 'STATUS_SUCCEEDED'] });
  p.set({ oldest: '1', gap: '200', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.deepEqual(p.sent[0], p.sent[1]);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 1 部。');
});

test('每批間隔超過上限時擋下並指出欄位，不送出', async () => {
  const p = boot();
  p.set({ oldest: '1', gap: '2147484', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /「每批間隔（秒）」最多 3600 秒/);
});

test('只填「排除（保留）含」：它是保護條件不是選取條件，不選任何影片、不送出', async () => {
  const p = boot();
  let asked = 0;
  p.ctx.confirm = () => { asked++; return true; };
  p.set({ nokw: 'zzz', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.equal(asked, 0);
  assert.equal(p.page.location.reloaded, 0);
  assert.equal(p.status(), '「排除（保留）含」只會保護影片，請再設定至少一個選取條件');
  await p.$('prev').onclick();
  assert.ok(p.rows.every((r) => !r.style.outline), '預覽也不框任何影片');
});

test('「排除（保留）含」搭配選取條件時照常生效', async () => {
  const p = boot();
  p.set({ oldest: '3', nokw: 'title 1', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's2']);
});

test('刪除確認框按取消：不送出，狀態列說明已取消', async () => {
  const p = boot();
  p.ctx.confirm = () => false;
  p.set({ oldest: '3', gap: '0', dry: false });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.equal(p.page.location.reloaded, 0);
  assert.equal(p.status(), '已取消，沒有刪除任何影片。');
});

// ---- 2026-12-22：排序方向只信得過看得到的證據
const NEWEST = [4, 3, 2, 1, 0], OLDEST = [0, 1, 2, 3, 4];
// 照送出的排序選項換掉整份清單（真的有效的排序指令）
const sorter = (log = []) => (rows, page, title) => {
  log.push(title);
  refill(rows, title === '新增日期（最舊）' ? OLDEST : NEWEST);
};

test('A1：隱藏資料的 selected 過期（說是最舊在前，畫面其實是最新在前）、也沒有 chip：不能刪到最新的 N 部', async () => {
  const p = boot({ chip: null, onSort: sorter() });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A1：判斷不出目前排序、排序指令又沒有反應：中止，不照畫面順序刪', async () => {
  const p = boot({ chip: null });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：.*排序/);
});

test('A1：判斷不出目前排序、其實已經是最舊在前：切到最新再切回來，第一部有跟著變才算確認', async () => {
  const log = [];
  const p = boot({ chip: null, onSort: sorter(log) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(log, ['新增日期（最舊）', '新增日期（最新）', '新增日期（最舊）']);
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A1：清單有重新載入但不管怎麼切順序都不變：確認不了方向，中止', async () => {
  // 送出排序後元件換新、內容順序不變（指令其實沒有生效），畫面是最新在前
  const p = boot({ chip: null, onSort: (rows) => refill(rows, NEWEST) });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：.*確認/);
});

test('A1：確認排序時切到最新之後就失敗：就算 chip 還寫著最舊，下一次也不能信它', async () => {
  let k = 0;
  const p = boot({ chip: null, onSort: (rows, page, title) => { if (++k <= 2) sorter()(rows, page, title); } });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), [], '第三次排序沒有反應，畫面停在最新在前');
  p.chips.push(Object.assign(new El('chip-view-model'), { textContent: '新增日期（最舊）' }));
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
});

test('A1：切成最舊在前之後，使用者換成別的排序但第一部剛好相同：重新切換，不照新順序刪', async () => {
  const p = boot({ sortIdx: 1, onSort: sorter() });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('prev').onclick();
  refill(p.rows, [0, 4, 3, 2, 1]);
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A1：載入途中換了排序但第一部剛好相同：不刪', async () => {
  const p = boot({ continuation: true, onLoad: (rows) => refill(rows, [0, 9, 8, 7, 6, 5, 4, 3, 2, 1]) });
  p.set({ ...REAL, oldest: '8' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：清單順序/);
});

test('A1：排序途中新舊清單混在一起：等舊的全部換掉才開始算', async () => {
  const p = boot({ sortIdx: 1, onSort: (rows) => {
    rows.unshift(makeRow(video(0)));
    setTimeout(() => refill(rows, OLDEST), 1);
  } });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A1：確認框列出第一部與最後一部的標題，看得出是從哪一頭刪', async () => {
  const p = boot();
  let msg;
  p.ctx.confirm = (m) => { msg = m; return false; };
  p.set({ gap: '0', dry: false, oldest: '3' });
  await p.$('del').onclick();
  assert.match(msg, /3 部/);
  assert.match(msg, /最早加入：「title 0」/);
  assert.match(msg, /最晚加入：「title 2」/);
  // 只選一部時不必重複列兩次
  p.set({ oldest: '1' });
  await p.$('del').onclick();
  assert.equal(msg.match(/title 0/g).length, 1);
});

// ---- A2：排序選項核對標題，不靠固定位置
for (const [lang, titles] of Object.entries({
  繁中: ['手動', '新增日期（最新）', '新增日期（最舊）', '最熱門', '發布日期（最新）', '發布日期（最舊）'],
  '繁中（香港用詞、半形括號）': ['手動', '加入日期 (最新)', '加入日期 (最舊)', '發佈日期 (最新)', '發佈日期 (最舊)'],
  簡中: ['手动', '添加日期（最新）', '添加日期（最早）', '最热门', '发布日期（最新）', '发布日期（最早）'],
  英文: ['Manual', 'Date added (newest)', 'Date added (oldest)', 'Most popular', 'Date published (newest)', 'Date published (oldest)'],
  日文: ['手動', '追加日（新しい順）', '追加日（古い順）', '人気順', '公開日（新しい順）', '公開日（古い順）'],
})) {
  test(`A2：${lang}介面，選項順序打亂或少一個也送對排序`, async () => {
    const oldestTitle = titles[2];
    for (const sortTitles of [titles, titles.slice(1), [...titles].reverse()]) {
      const log = [];
      const p = boot({ sortTitles, chip: titles[1], onSort: (rows, page, title) => { log.push(title); refill(rows, OLDEST); } });
      refill(p.rows, NEWEST);
      p.set({ ...REAL, oldest: '2' });
      await p.$('del').onclick();
      assert.deepEqual(log, [oldestTitle]);
      assert.deepEqual(ids(p), ['s0', 's1']);
    }
  });
}

test('A2：認不得的介面語言、缺少該選項、或有兩個都像：報錯，不送排序也不刪', async () => {
  for (const sortTitles of [
    ['수동', '추가된 날짜(최신순)', '추가된 날짜(오래된순)', '인기순'],
    ['手動', '新增日期（最新）', '發布日期（最舊）'],
    ['手動', '新增日期（最新）', '新增日期（最舊）', '新增日期 (最舊)'],
    ['手動', '新增日期（最新）', undefined],
  ]) {
    const log = [];
    // 沒有 chip 的版面，和 chip 剛好是第三個選項的版面都要擋
    for (const chip of [null, sortTitles[2]]) {
      if (chip === '新增日期（最舊）') continue;
      const p = boot({ sortTitles, chip, onSort: sorter(log) });
      refill(p.rows, NEWEST);
      p.set({ ...REAL, oldest: '2' });
      await p.$('del').onclick();
      assert.deepEqual([ids(p), log], [[], []]);
      assert.match(p.status(), /^錯誤：找不到「新增日期（最舊）」.*語言/);
    }
  }
});

test('A2：只用內容條件時和順序無關：認不得排序選項的語言也能用，而且不改清單排序', async () => {
  const log = [];
  const p = boot({ sortIdx: 0, sortTitles: ['수동', '추가된 날짜(최신순)', '추가된 날짜(오래된순)'], onSort: sorter(log) });
  p.set({ ...REAL, kw: 'title 3' });
  await p.$('del').onclick();
  assert.deepEqual([ids(p), log], [['s3'], []]);
});

// ---- A3：edit_playlist 的回應用請求內容對應，不用先進先出
const reqIds = (e) => e.actions.map((a) => a.setVideoId).join();
const succeeded = { status: 'STATUS_SUCCEEDED' }, failed = { status: 'STATUS_FAILED' };

test('A3：第一次逾時、重試時才收到遲到的成功回應：不重送、不錯位，後面的批次照常判斷', async () => {
  const replies = [];
  const p = boot({ reply: (ep, k) => new Promise((r) => {
    replies.push(r);
    // 第一批的回應在逾時之後（退避途中）才到
    if (k === 1) setTimeout(() => r(succeeded), 200); else r(k === 2 ? failed : succeeded);
  }) });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map(reqIds), ['s0,s1', 's2,s3', 's2,s3'], '第一批不重送；第二批失敗要重試');
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
});

test('A3：遲到的失敗回應不會算到重試的那一次頭上', async () => {
  let late;
  const p = boot({ reply: (ep, k) => new Promise((r) => {
    if (k === 1) { late = r; return; }
    late(failed);
    setTimeout(() => r(succeeded), 20);
  }) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
});

test('A3：使用者同時自己移除或儲存影片：那個回應不會被當成這一批的結果', async () => {
  const p = boot({
    reply: (ep, k) => new Promise((r) => setTimeout(() => r(k === 1 ? failed : succeeded), 30)),
    onEdit: (ep, page, k) => {
      if (k !== 1) return;
      p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: 'zz' }] }, succeeded);
      p.userEdit({ playlistId: 'PL9', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's0' }] }, succeeded);
    },
  });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2, '自己的那一批其實失敗了，要重試');
  assert.deepEqual(p.sent.map(reqIds), ['s0,s1', 's0,s1']);
});

test('A3：執行中使用者自己移除了還沒輪到的影片：後面的批次不再送那一部', async () => {
  const p = boot({ onEdit: (ep, page, k) => {
    if (k === 1) return p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's2' }] }, succeeded);
  }, reply: () => new Promise((r) => setTimeout(() => r(succeeded), 20)) });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map(reqIds), ['s0,s1', 's3']);
});

test('A3：使用者自己在這份清單移除影片後，要先重新整理才能再選（載入下一頁會跳過影片）', async () => {
  const p = boot();
  await p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's0' }] }, succeeded);
  p.set({ ...REAL, oldest: '1' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：這個分頁打開之後，這份清單被修改過/);
});

test('A3：各種送法（Request、字串、位元組、gzip）都讀得到請求內容，也不影響 YouTube 自己讀請求與回應', async () => {
  for (const how of ['request', 'string', 'bytes', 'gzip']) {
    const p = boot({ how });
    p.set({ ...REAL, oldest: '1' });
    await p.$('del').onclick();
    assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 1 部。', how);
    assert.equal(p.seenByServer.length, 1);
    assert.equal(p.seenByServer[0].actions[0].setVideoId, 's0');
  }
  const p = boot();
  const r = await p.userEdit({ playlistId: 'X', actions: [] }, { status: 'STATUS_SUCCEEDED', more: 1 });
  assert.equal((await r.json()).more, 1);
});

test('A3：請求內容讀不出來、對不上回應：停下來說清楚，不猜成功也不重送', async () => {
  const p = boot({ how: 'garbage' });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.match(p.status(), /^錯誤：.*無法確認.*重新整理/);
  await p.$('del').onclick();
  assert.match(p.status(), /^錯誤：這個分頁打開之後，這份清單被修改過/);
});

test('A3：網路斷線時馬上知道失敗，YouTube 那邊照樣收到原本的錯誤', async () => {
  const p = boot({ reply: (ep, k) => (k === 1 ? Promise.reject(new TypeError('Failed to fetch')) : succeeded) });
  p.set({ ...REAL, oldest: '1' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.equal(p.fetchErrors.length, 1);
});

test('A3：完全攔不到請求（YouTube 改用別的方式送）：不當成功，也不一直重送同一批', async () => {
  const p = boot();
  p.set({ ...REAL, oldest: '4', size: '2' });
  p.ctx.document.querySelector('ytd-app').resolveCommand = (cmd) => p.sent.push(cmd.playlistEditEndpoint);
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.match(p.status(), /^錯誤：無法確認/);
});

test('A3：在別的頁面移除影片後才點進清單：YouTube 可能沿用舊頁，仍要重新整理，並說明原因', async () => {
  const p = boot();
  p.navigate('?v=v0', '/watch');
  await p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: 'v0' }] }, succeeded);
  p.navigate('?list=WL');
  p.set({ ...REAL, oldest: '1' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：這個分頁打開之後，這份清單被修改過.*請重新整理頁面/);
});

test('A3：載入途中使用者自己移除影片：位置不準了，不刪', async () => {
  const p = boot({ continuation: true, onLoad: (rows) => {
    p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's0' }] }, succeeded);
    setTimeout(() => rows.push(makeRow(video(6))), 1);
  } });
  p.set({ ...REAL, oldest: '6' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：清單在載入途中被修改過/);
});

// ---- A4：同時開好幾個分頁
test('A4：另一個分頁正在刪同一份清單：這個分頁不能動；換別份清單可以', async () => {
  const browser = newBrowser();
  let during;
  const b = boot({ browser });
  b.set({ ...REAL, oldest: '2' });
  const a = boot({ browser, onEdit: () => { during ??= (async () => {
    await b.$('del').onclick();
    const first = b.status();
    b.navigate('?list=OTHER');
    await b.$('prev').onclick();
    return [first, b.status()];
  })(); } });
  a.set({ ...REAL, oldest: '4', size: '2' });
  await a.$('del').onclick();
  const [same, other] = await during;
  assert.match(same, /^錯誤：另一個分頁正在處理這份清單/);
  assert.match(other, /符合 2 部/);
  assert.equal(b.sent.length, 0);
  assert.equal(a.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
});

test('A4：別的分頁刪完之後，先前就開著的分頁要重新整理才能再刪；之後新開的可以', async () => {
  const browser = newBrowser();
  const a = boot({ browser }), b = boot({ browser });
  a.set({ ...REAL, oldest: '2' });
  await a.$('del').onclick();
  b.set({ ...REAL, oldest: '2' });
  await b.$('del').onclick();
  assert.equal(b.sent.length, 0);
  assert.match(b.status(), /^錯誤：這個分頁打開之後，這份清單被修改過/);
  await new Promise((r) => setTimeout(r, 5));
  const c = boot({ browser });
  c.set({ ...REAL, oldest: '2' });
  await c.$('del').onclick();
  assert.equal(c.sent.length, 1);
});

test('A4：刪完自動重新整理前先隔一下，新頁面才不會被自己剛才的紀錄擋住', async () => {
  const browser = newBrowser();
  const p = boot({ browser });
  let ms;
  p.page.location.reload = () => { ms = Date.now() - Number(browser.store.get('wlCleaner:changed:WL')); };
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.ok(ms >= 20, `只隔了 ${ms} ms`);
});

test('A4：一送出就先通知別的分頁，不等回應（分頁可能在這時被關掉）', async () => {
  const browser = newBrowser();
  const sent = new Promise((resolve) => {
    // 回應永遠不會到，等於分頁在這時被關掉
    const a = boot({ browser, noReply: [1], onEdit: resolve });
    a.set({ ...REAL, oldest: '2' });
    a.$('del').onclick();
  });
  await sent;
  assert.ok(Number(browser.store.get('wlCleaner:changed:WL')) > 0);
});

test('A4：載入途中別的分頁改了這份清單：不刪', async () => {
  const browser = newBrowser();
  const other = boot({ browser });
  const p = boot({ browser, continuation: true, onLoad: (rows) => {
    other.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's0' }] }, succeeded);
    setTimeout(() => rows.push(makeRow(video(6))), 1);
  } });
  p.set({ ...REAL, oldest: '6' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：清單在載入途中被修改過/);
});

test('A4：操作失敗或停止後會放開鎖；時鐘往回調過的紀錄不會讓清單永遠不能用', async () => {
  const browser = newBrowser();
  const a = boot({ browser, hasApp: false }), b = boot({ browser });
  a.set({ oldest: '1' });
  await a.$('prev').onclick();
  assert.match(a.status(), /^錯誤：找不到 YouTube/);
  browser.store.set('wlCleaner:changed:WL', String(Date.now() + 1e9));
  b.set({ oldest: '1' });
  await b.$('prev').onclick();
  assert.match(b.status(), /符合 1 部/);
});

test('A4：localStorage 被瀏覽器設定封鎖：無法知道別的分頁換了帳號，不刪並說明原因；預覽與模擬照常', async () => {
  const deny = () => { throw new Error('denied'); };
  const p = boot({ browser: { ...newBrowser(), localStorage: { getItem: deny, setItem: deny, removeItem: deny } } });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：瀏覽器沒有存下帳號記號.*不送出刪除.*網站資料/);
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 4 部.*注意：現在無法確認 YouTube 帳號，不能刪除/);
  p.set({ dry: true });
  await p.$('del').onclick();
  assert.match(p.status(), /^完成，模擬 4 部。/);
});

// ---- A5：被限速時照 YouTube 說的等
// 每批之間的等待：去掉 edit 逾時的 60 秒計時器，以及最後重新整理前固定隔的 50 毫秒
const pauses = (p) => p.waits.filter((ms) => ms !== 60000 && ms !== 50);

test('A5：429 帶 Retry-After（秒數）：至少等那麼久才重試，之後每批間隔也拉長', async () => {
  const p = boot({ https: [429], headers: { 1: { 'retry-after': '120' } }, reply: (ep, k) => (k === 1 ? {} : succeeded) });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map(reqIds), ['s0,s1', 's0,s1', 's2,s3']);
  const [first, second] = pauses(p);
  assert.equal(first, 120000);
  assert.ok(second >= 10000 && second <= 12000, `被限速後的間隔 ${second}`);
});

test('A5：Retry-After 是日期也看得懂；看不懂或比退避短就照一般退避', async () => {
  for (const [value, lo, hi] of [
    [new Date(Date.now() + 300000).toUTCString(), 290000, 300000],
    ['soon', 10000, 10000], ['1', 10000, 10000], [new Date(0).toUTCString(), 10000, 10000],
  ]) {
    const p = boot({ headers: { 1: { 'retry-after': value } }, https: [429], reply: (ep, k) => (k === 1 ? {} : succeeded) });
    p.set({ ...REAL, oldest: '1' });
    await p.$('del').onclick();
    const [ms] = pauses(p);
    assert.ok(ms >= lo && ms <= hi, `${value}：等 ${ms}`);
    assert.equal(p.sent.length, 2);
  }
});

test('A5：要求等超過一小時：停止並說明，不掛著等', async () => {
  const p = boot({ https: [429], headers: { 1: { 'retry-after': '7200' } }, reply: () => ({}) });
  p.set({ ...REAL, oldest: '1' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.match(p.status(), /^錯誤：YouTube 要求等 120 分鐘/);
});

test('A5：每批間隔加隨機，只會比設定的長、最多長兩成', async () => {
  const p = boot();
  p.set({ ...REAL, gap: '20', oldest: '5', size: '1' });
  await p.$('del').onclick();
  const w = pauses(p);
  assert.equal(w.length, 4);
  assert.ok(w.every((ms) => ms >= 20000 && ms <= 24000), String(w));
  assert.ok(new Set(w).size > 1);
});

// ---- A6：停止時已送出的那一批
test('A6：送出後按停止、那一批沒有回應：說明要等多久，並註明那幾部結果不明', async () => {
  let shown;
  const p = boot({ noReply: [2], onEdit: (ep, page, k) => { if (k === 2) setTimeout(() => { p.$('stop').onclick(); shown = p.status(); }, 20); } });
  p.set({ ...REAL, oldest: '5', size: '2' });
  await p.$('del').onclick();
  assert.match(shown, /^停止中….*最多 60 秒/);
  assert.equal(p.sent.length, 2);
  assert.match(p.ctx.sessionStorage.wlCleanerMsg, /^已停止，移除 2 部。另有 2 部已送出但沒有收到結果/);
});

test('A6：送出後按停止、那一批有回應：照實計數，不多說', async () => {
  const p = boot({ onEdit: () => p.$('stop').onclick() });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '已停止，移除 2 部。');
});

test('A6：逾時後才收到成功、接著在退避途中按停止：算進已移除，不說結果不明', async () => {
  const p = boot({ reply: () => new Promise((r) => { setTimeout(() => r(succeeded), 200); setTimeout(() => p.$('stop').onclick(), 400); }) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '已停止，移除 2 部。');
});

// ---- A7：清單沒有載入完整
test('A7：清單沒有載入完整：確認框和結果都要說，載入完整時不說', async () => {
  for (const continuation of [true, false]) {
    let msg;
    const p = boot({ continuation });
    p.ctx.confirm = (m) => { msg = m; return true; };
    p.set({ gap: '0', dry: false, watch: 'unseen' });
    await p.$('del').onclick();
    assert.equal(/清單沒有載入完整/.test(msg), continuation);
    assert.equal(/清單沒有載入完整/.test(p.ctx.sessionStorage.wlCleanerMsg), continuation);
    assert.match(p.ctx.sessionStorage.wlCleanerMsg, /^完成，移除 5 部。/);
  }
});

// ---- A8：影片資料裡沒有清單 ID
test('A8：沒有一部影片看得出屬於哪份清單：不刪；只有個別影片缺欄位時照常', async () => {
  const p = boot();
  p.rows.forEach((r, i) => { r.data = video(i, null); });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：無法確認畫面上的影片屬於這份清單.*重新整理試一次.*手動移除/);
  p.rows.forEach((r, i) => { r.data = video(i, i === 0 ? null : 'WL'); });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A8：缺欄位的影片和別份清單的影片混在一起：不刪', async () => {
  const p = boot();
  p.rows.forEach((r, i) => { r.data = video(i, [null, null, 'WL', 'WL', 'OLD'][i]); });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：.*別份清單/);
});

test('A3：換排序、改清單名稱也走 edit_playlist：不算改過影片，切完排序照常刪', async () => {
  const p = boot({ sortIdx: 1, onSort: (rows, page, title) => {
    p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_SET_PLAYLIST_VIDEO_ORDER', playlistVideoOrder: 2 }] }, succeeded);
    setTimeout(() => sorter()(rows, page, title), 1);
  } });
  refill(p.rows, NEWEST);
  await p.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_SET_PLAYLIST_NAME', playlistName: 'x' }] }, succeeded);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.status(), '完成，移除 2 部。重新整理中…');
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('A3：認不得的修改動作（例如「移除看過的影片」）也算改過；加入影片與改設定不算', async () => {
  const select = async (action) => {
    const p = boot();
    await p.userEdit({ playlistId: 'WL', actions: [action] }, succeeded);
    // 換排序的請求還沒處理完時會重新確認排序，這裡要測的是處理完之後
    await new Promise((r) => setTimeout(r, 5));
    p.set({ ...REAL, oldest: '1' });
    await p.$('del').onclick();
    return p;
  };
  for (const action of [{ action: 'ACTION_REMOVE_WATCHED_VIDEOS' }, { action: 'ACTION_SOMETHING_NEW' }, {}]) {
    const p = await select(action);
    assert.equal(p.sent.length, 0, JSON.stringify(action));
    assert.match(p.status(), /^錯誤：.*重新整理/);
  }
  for (const action of ['ACTION_ADD_VIDEO', 'ACTION_SET_PLAYLIST_VIDEO_ORDER', 'ACTION_SET_PLAYLIST_NAME', 'ACTION_SET_PLAYLIST_PRIVACY']) {
    assert.deepEqual(ids(await select({ action, addedVideoId: 'v9' })), ['s0'], action);
  }
});

test('A3：用其他選單移除（依影片 ID）或搬動影片：要先重新整理才能再選', async () => {
  for (const action of ['ACTION_REMOVE_VIDEO_BY_VIDEO_ID', 'ACTION_MOVE_VIDEO_AFTER', 'ACTION_MOVE_VIDEO_BEFORE']) {
    const p = boot();
    await p.userEdit({ playlistId: 'WL', actions: [{ action, setVideoId: 's0', removedVideoId: 'v0' }] }, succeeded);
    p.set({ ...REAL, oldest: '1' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 0, action);
  }
});

test('同一頁被載入兩次（使用者捲到底時 YouTube 自己也在載入）：重複的不佔名額，也不重複送', async () => {
  for (const [cond, want] of [[{ keep: '3' }, ['s0', 's1', 's2']], [{ oldest: '7' }, ['s0', 's1', 's2', 's3', 's4', 's5', 's6']]]) {
    // 清單是 0–8，一頁 3 部；第二頁（3–5）被載入兩次
    const pages = [[3, 4, 5, 3, 4, 5], [6, 7, 8]];
    if (cond.keep) pages.pop();
    const p = boot({ n: 3, continuation: () => pages.length > 0, onLoad: (rows) => rows.push(...pages.shift().map((i) => makeRow(video(i)))) });
    p.set({ ...cond, gap: '0', dry: false, ask: false });
    await p.$('del').onclick();
    assert.deepEqual(p.sent.flatMap((e) => e.actions.map((a) => a.setVideoId)), want);
    assert.equal(p.ctx.sessionStorage.wlCleanerMsg, `完成，移除 ${want.length} 部。`);
  }
});

test('剛點進另一份清單、畫面還是上一份的影片就按刪除：新清單載入進來不能當成「排序換好了」', async () => {
  const p = boot({
    sortIdx: 1,
    // 換排序的指令沒生效，這時新清單的影片（最新在前）才載入進來
    onSort: (rows) => rows.splice(0, rows.length, ...[9, 8, 7, 6, 5].map((i) => makeRow(video(i, 'OTHER')))),
  });
  p.page.location.search = '?list=OTHER';
  p.set({ oldest: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.equal(p.status(), '錯誤：畫面上還是別份清單的影片，請等頁面載入完或重新整理後再試');
});

test('第一次沒收到結果、重試得到明確的失敗後按停止：仍要說那幾部可能已經移除', async () => {
  const p = boot({
    noReply: [1],
    // 其實第一次就刪掉了，重試時影片已經不在，伺服器回失敗
    reply: () => ({ status: 'STATUS_FAILED' }),
    onEdit: (ep, page, k) => { if (k === 2) p.$('stop').onclick(); },
  });
  p.set({ oldest: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '已停止，移除 0 部。另有 2 部已送出但沒有收到結果，可能也移除了，請以清單上方的總數為準。');
});

test('一直沒收到結果、最後放棄：錯誤訊息要說那幾部可能已經移除', async () => {
  const p = boot({ noReply: [1], reply: () => ({ status: 'STATUS_FAILED' }), fast: true });
  p.set({ oldest: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.match(p.status(), /^錯誤：連續失敗，已停止。已移除 0 部。另有 2 部已送出但沒有收到結果/);
});

test('A8：第一頁都缺清單欄位、後面載入的才看得出屬於這份清單：不必換排序時照常刪', async () => {
  for (const cond of [{ kw: 'title 1' }, { oldest: '4' }]) {
    let more = true;
    const p = boot({ n: 0, continuation: () => more, onLoad: (rows) => { more = false; rows.push(makeRow(video(2)), makeRow(video(3))); } });
    p.rows.push(makeRow(video(0, null)), makeRow(video(1, null)));
    p.set({ ...cond, gap: '0', dry: false, ask: false });
    await p.$('del').onclick();
    assert.deepEqual(p.sent.flatMap((e) => e.actions.map((a) => a.setVideoId)), cond.kw ? ['s1'] : ['s0', 's1', 's2', 's3']);
  }
});

// ---- 隨機情境：假的伺服器有自己的清單，回應隨機成功、遲到、部分成功、5xx／429／401、斷線或不回；
// 途中隨機停止、切走、換排序、使用者自己移除、同一頁載入兩次、關掉分頁再開。
// 不管怎麼組合，送出的每一部都必須是確認框當下選中的，而且照伺服器上真正的清單算也符合條件
const rng = (seed) => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
async function randomRun(seed) {
  const rand = rng(seed), int = (n) => Math.floor(rand() * n), chance = (x) => rand() < x;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const PAGE = 5, total = 4 + int(20), browser = newBrowser(), log = [], bad = [];
  // 伺服器上的清單，最舊在前
  let live = Array.from({ length: total }, (_, i) => i), sends = 0;
  const data = (i) => ({
    ...video(i), title: { simpleText: `title ${i}${i % 4 === 1 ? ' KEEP' : ''}${i % 3 ? ' pick' : ''}` },
    thumbnailOverlays: i % 2 ? [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: 95 } }] : [],
  });
  const remove = (acts) => { live = live.filter((i) => !acts.some((a) => a.setVideoId === `s${i}`)); };
  for (let session = 0; session < 3 && !bad.length; session++) {
    let closed = false, loaded = Math.min(PAGE, live.length), confirmed = null, plan;
    const headers = {}, f = {};
    const wrong = (why) => bad.push(`seed ${seed} 第 ${session} 頁：${why} ${JSON.stringify({ f, confirmed, live, log })}`);
    const p = boot({
      n: 0, browser, fast: true, headers,
      https: { shift: () => plan.http },
      continuation: () => loaded < live.length,
      onLoad: (rows) => {
        const at = loaded, twice = chance(0.15);
        if (chance(0.05)) return;
        setTimeout(() => {
          const add = () => rows.push(...live.slice(at, at + PAGE).map((i) => makeRow(data(i))));
          add();
          // 使用者同時捲到底，YouTube 自己也載入了同一頁
          if (twice) add();
          loaded = Math.max(loaded, at + PAGE);
        }, int(4));
      },
      onEdit: ({ playlistId, actions }, page, k) => {
        if (closed) return wrong('關掉之後還在送');
        const kind = ['ok', 'ok', 'ok', 'late', 'partial', '500', '500done', '429', '401', 'cut', 'never'][int(11)];
        plan = { kind, http: { 500: 500, '500done': 500, 429: 429, 401: 401 }[kind] ?? 200, wait: chance(0.2) ? 40 : int(4), applied: chance(0.5) };
        if (kind === '429') headers[k] = { 'retry-after': String(int(20)) };
        const sent = actions.map((a) => a.setVideoId);
        log.push(`${kind}:${sent}`);
        sends++;
        if (!confirmed) wrong('還沒確認就送出');
        else if (sent.some((id) => !confirmed.includes(id))) wrong('送出了沒有選中的影片');
        if (playlistId !== 'WL' || actions.some((a) => a.action !== 'ACTION_REMOVE_VIDEO')) wrong('清單或動作不對');
        if (new Set(sent).size !== sent.length) wrong('同一批有重複的影片');
        const event = int(8);
        if (event === 0) setTimeout(() => p.$('stop').onclick(), int(8));
        if (event === 1) setTimeout(() => p.navigate(...(plan.applied ? ['?list=OTHER'] : ['?v=v1&list=WL', '/watch'])), int(8));
        if (event === 2) p.rows.reverse();
        if (event === 3) p.rows.forEach((r, i) => { r.data = data(100 + i); });
        if (event === 4 && live.length) {
          const mine = [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: `s${live[int(live.length)]}` }];
          remove(mine);
          p.userEdit({ playlistId: 'WL', actions: mine }, { status: 'STATUS_SUCCEEDED' });
        }
      },
      reply: async ({ actions }) => {
        const { kind, wait, applied } = plan;
        await sleep(wait);
        if (kind === 'partial') {
          remove(actions.slice(0, Math.ceil(actions.length / 2)));
          return { status: 'STATUS_FAILED' };
        }
        if (/^(ok|late|500done)$/.test(kind) || (/^(cut|never)$/.test(kind) && applied)) remove(actions);
        if (kind === 'never') return new Promise(() => {});
        if (kind === 'cut') throw new Error('斷線');
        if (kind === 'late') await sleep(110);
        return /^(ok|late)$/.test(kind) ? { status: 'STATUS_SUCCEEDED' } : { error: { code: plan.http } };
      },
    });
    p.rows.push(...live.slice(0, loaded).map((i) => makeRow(data(i))));
    const mode = int(3);
    if (mode === 0) f.oldest = 1 + int(12);
    if (mode === 1) f.keep = 1 + int(8);
    if (mode === 2 || chance(0.3)) f.kw = 'pick';
    if (chance(0.3)) f.nokw = 'keep';
    if (chance(0.3)) f.watch = 'done';
    p.set({ ...REAL, ask: true, size: String(1 + int(5)) });
    p.set(f);
    p.ctx.confirm = (msg) => {
      confirmed = p.rows.filter((r) => r.style.outline).map((r) => r.data.setVideoId);
      const unique = [...new Set(confirmed)];
      const notMatching = unique.map((s) => +s.slice(1)).filter((i) => {
        const at = live.indexOf(i);
        return (at >= 0 && ((f.oldest && at >= f.oldest) || (f.keep && live.length - 1 - at < f.keep)))
          || (f.kw && i % 3 === 0) || (f.nokw && i % 4 === 1) || (f.watch && i % 2 === 0);
      });
      if (notMatching.length) wrong(`選中了不符合條件的 ${notMatching}`);
      if (!msg.includes(`永久移除 ${unique.length} 部影片`)) wrong(`確認框的部數不對：${msg}`);
      return true;
    };
    // 同一頁最多操作三次，切走就換下一頁；中途可能直接關掉分頁，伺服器照樣會處理已送出的那一批
    for (let k = 0; k < 3 && !closed && !p.page.location.reloaded && p.page.location.search === '?list=WL'; k++) {
      confirmed = null;
      const going = p.$('del').onclick();
      if (chance(0.2)) {
        await sleep(int(30));
        p.$('stop').onclick();
        closed = true;
        browser.locks.release();
      } else await going;
    }
    await sleep(2);
  }
  return { sends, bad };
}
test('隨機情境（random）：實際送出的刪除永遠是選中的子集，也符合伺服器上真正的清單', async () => {
  // 要多跑：WLC_ROUNDS=2000 WLC_SEED=1000 node --test tests/panel.test.js
  const first = Number(process.env.WLC_SEED ?? 1), rounds = Number(process.env.WLC_ROUNDS ?? 200);
  const all = [];
  for (let at = 0; at < rounds; at += 40) {
    all.push(...await Promise.all(Array.from({ length: Math.min(40, rounds - at) }, (_, i) => randomRun(first + at + i))));
  }
  const bad = all.flatMap((r) => r.bad);
  assert.equal(bad.length, 0, `${bad.length} 個問題，前幾個：\n${bad.slice(0, 5).join('\n')}`);
  assert.ok(all.reduce((n, r) => n + r.sends, 0) > rounds, '情境要真的跑到刪除');
});

// ---- 第六輪：排序的競態、缺欄位、登入過期
test('換排序後只有第一部有資料、而且順序沒變：仍要確認方向，不能當成只有一部的清單', async () => {
  // 排序指令怎麼送都沒用，清單一直是最新在前；重新載入時其他元件的資料晚一點才填進來
  const p = boot({ sortIdx: 1, onSort: (rows) => {
    refill(rows, [4, 3, 2, 1, 0]);
    const later = rows.slice(1).map((r) => [r, r.data]);
    later.forEach(([r]) => { r.data = undefined; });
    setTimeout(() => later.forEach(([r, d]) => { r.data = d; }), 1);
  } });
  refill(p.rows, [4, 3, 2, 1, 0]);
  p.set({ ...REAL, oldest: '1' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：無法確認清單是不是「最舊在前」/);
});

test('看不出有沒有看過（觀看進度的欄位缺了或改名）：「沒看過」不選，其他條件照常', async () => {
  const p = boot({ n: 4 });
  p.rows[0].data.thumbnailOverlays = [{ thumbnailOverlayResumePlaybackRenderer: {} }];
  delete p.rows[1].data.thumbnailOverlays;
  p.set({ ...REAL, watch: 'unseen' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s2', 's3']);
  for (const watch of ['seen', 'done']) {
    const q = boot({ n: 1 });
    q.rows[0].data.thumbnailOverlays = [{ thumbnailOverlayResumePlaybackRenderer: {} }];
    q.set({ ...REAL, watch });
    await q.$('del').onclick();
    assert.deepEqual(ids(q), []);
  }
});

test('排序指令沒生效、但重新載入時最上面剛好多了一部新影片：不能當成「換成最舊在前」', async () => {
  // 不管送哪個排序都是最新在前；別的裝置剛加了第 5 部
  const p = boot({ sortIdx: 1, onSort: (rows) => refill(rows, [5, 4, 3, 2, 1, 0]) });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：無法確認清單是不是「最舊在前」/);
});

test('使用者剛用 YouTube 的選單換成最舊在前、標籤先變而清單還沒換：不能照舊順序刪', async () => {
  const p = boot({ sortIdx: 1, onSort: sorter() });
  refill(p.rows, NEWEST);
  p.pageClick();
  p.chips[0].textContent = '新增日期（最舊）';
  // 清單還沒換好時又點了頁面別的地方
  p.pageClick();
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
  // 清單已經換好就直接信標籤，不多切一次
  const log = [];
  const q = boot({ sortIdx: 1, onSort: sorter(log) });
  refill(q.rows, NEWEST);
  q.pageClick();
  q.chips[0].textContent = '新增日期（最舊）';
  refill(q.rows, OLDEST);
  q.set({ ...REAL, oldest: '2' });
  await q.$('del').onclick();
  assert.deepEqual([ids(q), log], [['s0', 's1'], []]);
});

test('切換排序時只有第一部先有資料：之後使用者換了排序、第一部剛好相同，仍要重新切換', async () => {
  let first = true;
  const p = boot({ sortIdx: 1, onSort: (rows, page, title) => {
    sorter()(rows, page, title);
    if (!first) return;
    first = false;
    const later = rows.slice(1).map((r) => [r, r.data]);
    later.forEach(([r]) => { r.data = undefined; });
    setTimeout(() => later.forEach(([r, d]) => { r.data = d; }), 20);
  } });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '1' });
  await p.$('prev').onclick();
  await new Promise((r) => setTimeout(r, 40));
  await p.$('prev').onclick();
  refill(p.rows, [0, 4, 3, 2, 1]);
  p.set({ oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('標題或頻道讀不出來（欄位改名）：有設「排除（保留）含」時不選，免得刪掉該保留的影片', async () => {
  const make = () => {
    const p = boot({ n: 4 });
    // 該保留的影片，標題換成沒見過的格式
    p.rows[0].data.title = { content: '演唱會' };
    delete p.rows[1].data.shortBylineText;
    // 失效的影片本來就沒有頻道，標題讀得到就照常
    Object.assign(p.rows[2].data, { shortBylineText: undefined, isPlayable: false });
    return p;
  };
  const p = make();
  p.set({ ...REAL, oldest: '4', nokw: '演唱會' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s2', 's3']);
  // 沒設保護條件就不受影響
  const q = make();
  q.set({ ...REAL, oldest: '4' });
  await q.$('del').onclick();
  assert.deepEqual(ids(q), ['s0', 's1', 's2', 's3']);
});

test('第一次沒收到結果、重試時登入過期（HTTP 401）：錯誤訊息仍要說那幾部可能已經移除', async () => {
  const p = boot({ noReply: [1], https: [401], reply: () => ({ error: { code: 401 } }), fast: true });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.match(p.status(), /^錯誤：沒有權限修改這份清單（HTTP 401），已停止。已移除 0 部。另有 2 部已送出但沒有收到結果/);
  // 一開始就沒有權限：伺服器沒有執行，不說結果不明
  const q = boot({ https: [401], reply: () => ({ error: { code: 401 } }) });
  q.set({ ...REAL, oldest: '2' });
  await q.$('del').onclick();
  assert.equal(q.status(), '錯誤：沒有權限修改這份清單（HTTP 401），已停止。已移除 0 部。請重新整理頁面看目前的總數，再按一次可以接著刪。');
});

// ---- 第七輪：回應格式變化、結果不明、排序方向
test('清單下面還有「載入更多」、但裡面的欄位改名讀不到：不能說整份都檢查過了', async () => {
  const p = boot({ continuation: true });
  p.ctx.document.querySelector('ytd-continuation-item-renderer').data = { continuationCommand: {} };
  p.set({ kw: 'title 1' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 1 部.*注意：清單沒有載入完整/);
});

test('有影片元件還沒有資料：沒檢查到的部數要講明，不能說成整份都檢查過了', async () => {
  const p = boot();
  p.rows[1].data = undefined;
  p.set({ watch: 'unseen' });
  await p.$('prev').onclick();
  assert.match(p.status(), /^已載入 4 部，符合 4 部.*注意：有 1 部影片還沒有資料，沒有檢查到/);
});

// ---- 第八輪：換排序時影片資料分幾次填進來
for (const [name, blank] of [
  ['只有第二部先有資料', (rows) => [rows[0], ...rows.slice(2)]],
  ['第一部一直沒有資料', (rows) => [rows[0]]],
]) test(`排序指令沒生效、重新載入後${name}：對不出順序有沒有變，不能當成「換成最舊在前」`, async () => {
  const p = boot({ sortIdx: 1, onSort: (rows) => {
    refill(rows, NEWEST);
    const later = blank(rows).map((r) => [r, r.data]);
    later.forEach(([r]) => { r.data = undefined; });
    // 第一部的資料一直沒來，其他的晚一點才填進來
    setTimeout(() => later.forEach(([r, d]) => { if (r !== rows[0]) r.data = d; }), 1);
  } });
  refill(p.rows, NEWEST);
  p.set({ ...REAL, oldest: '3' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：無法確認清單是不是「最舊在前」/);
});

test('切換排序前第一部還沒有資料、排序指令又沒生效：不能當成「換成最舊在前」', async () => {
  const p = boot({ sortIdx: 1, onSort: (rows) => refill(rows, NEWEST) });
  refill(p.rows, NEWEST);
  // 按下時只有第二部有資料
  p.rows.forEach((r, i) => { if (i !== 1) r.data = undefined; });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：無法確認清單是不是「最舊在前」/);
});

for (const [name, http, headers, msg] of [
  ['登入過期', 401, {}, /^錯誤：沒有權限修改這份清單（HTTP 401），已停止。已移除 2 部。請重新整理/],
  ['要求等很久', 429, { 2: { 'retry-after': '7200' } }, /^錯誤：YouTube 要求等 120 分鐘再試，已停止。已移除 2 部。請之後/],
]) test(`重試送出後才收到第一次遲到的成功、重試本身卻${name}：錯誤訊息要算進已移除，不能說 0 部`, async () => {
  let late;
  const p = boot({ https: [200, http], headers, fast: true, reply: (ep, k) => new Promise((r) => {
    if (k === 1) { late = r; return; }
    late(succeeded);
    setTimeout(() => r({ error: { code: http } }), 20);
  }) });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.match(p.status(), msg);
});

test('最後一頁的影片資料分幾次填進來：等填齊再選，不漏掉後面幾部', async () => {
  let more = true;
  const p = boot({ n: 2, continuation: () => more, onLoad: (rows) => {
    more = false;
    const add = [2, 3, 4].map((i) => makeRow(video(i)));
    const later = add.slice(1).map((r) => [r, r.data]);
    later.forEach(([r]) => { r.data = undefined; });
    rows.push(...add);
    setTimeout(() => later.forEach(([r, d]) => { r.data = d; }), 1);
  } });
  p.set({ ...REAL, kw: 'title' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1', 's2', 's3', 's4']);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 5 部。');
});

test('按下時第一部的資料還沒填進來、載入途中才填好：不能誤報「清單順序變了」', async () => {
  const p = boot();
  const d = p.rows[0].data;
  p.rows[0].data = undefined;
  setTimeout(() => { p.rows[0].data = d; }, 1);
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1']);
});

test('還在等影片資料填齊時按停止或離開清單：不能接著送出換排序', async () => {
  for (const act of [(p) => p.$('stop').onclick(), (p) => p.navigate('?list=OTHER')]) {
    let sorts = 0;
    const p = boot({ sortIdx: 0, onSort: () => { sorts++; } });
    p.rows[0].data = undefined;
    p.set({ ...REAL, oldest: '2' });
    const running = p.$('del').onclick();
    act(p);
    await running;
    assert.equal(sorts, 0);
    assert.equal(p.sent.length, 0);
    assert.match(p.status(), /已停止，沒有刪除任何影片/);
  }
});

test('被限速（HTTP 429）是伺服器沒有執行：停止或放棄時不能說那幾部「可能也移除了」', async () => {
  const reply = () => ({ error: { code: 429 } });
  const long = boot({ https: [429], headers: { 1: { 'retry-after': '7200' } }, reply });
  long.set({ ...REAL, oldest: '2' });
  await long.$('del').onclick();
  assert.equal(long.status(), '錯誤：YouTube 要求等 120 分鐘再試，已停止。已移除 0 部。請之後重新整理頁面再繼續');
  // 更早那次沒收到結果的，後來被限速仍然要說
  const lost = boot({ noReply: [1], https: [429], headers: { 2: { 'retry-after': '7200' } }, reply, fast: true });
  lost.set({ ...REAL, oldest: '2' });
  await lost.$('del').onclick();
  assert.match(lost.status(), /已移除 0 部。另有 2 部已送出但沒有收到結果/);
});

test('送出第二批時 YouTube 元件出錯或不見了：要說之前已移除幾部、這一批結果不明，也要先重新整理才能再選', async () => {
  const p = boot({ onEdit: (ep, page, k) => { if (k === 2) throw new Error('boom'); } });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.match(p.status(), /^錯誤：無法確認這一批 2 部的結果（可能已經移除），已停止。之前已移除 2 部。/);
  await p.$('del').onclick();
  assert.equal(p.sent.length, 2);
  assert.match(p.status(), /請重新整理頁面再操作/);
});

test('介面語言不支援、讀不出發布時間：「發布超過 N 天」不選，但要說有幾部沒辦法判斷', async () => {
  const p = boot();
  p.rows.forEach((r, i) => { if (i > 1) r.data.videoInfo = { runs: [{ text: 'hace 3 años' }] }; });
  p.set({ age: '30' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 2 部.*有 3 部讀不出發布時間/);
  // 本來就不符合其他條件的不算；沒用這個條件時不提
  p.set({ age: '30', kw: 'title 4' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 0 部.*有 1 部讀不出發布時間/);
  p.set({ age: '', kw: 'title' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 5 部/);
  assert.doesNotMatch(p.status(), /發布時間/);
});

test('等換排序時按停止：說已停止，不刪也不再換第二次排序', async () => {
  let sorts = 0;
  const p = boot({ sortIdx: 1, onSort: () => { sorts++; p.$('stop').onclick(); } });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.status(), '錯誤：已停止，沒有刪除任何影片');
  assert.equal(sorts, 1);
  assert.equal(p.sent.length, 0);
});

// 每個帳號的稍後觀看 ID 都是 WL，setVideoId 在不同清單之間又會重複：舊分頁照送的話，刪到的是新帳號的影片
test('別的分頁換了帳號或頻道：舊分頁不能再刪，重新整理後可以', async () => {
  const browser = newBrowser();
  const old = boot({ browser, account: 'A||' });
  old.set({ ...REAL, oldest: '2' });
  const now = boot({ browser, account: 'B||' });
  await old.$('del').onclick();
  assert.equal(old.sent.length, 0);
  assert.match(old.status(), /^錯誤：.*換過帳號或頻道.*重新整理/);
  now.set({ ...REAL, oldest: '2' });
  await now.$('del').onclick();
  assert.equal(now.sent.length, 1);
});

test('刪到一半或確認框開著時，別的分頁換了帳號：後面的批次不送，說明已移除幾部', async () => {
  const browser = newBrowser();
  const p = boot({ browser, account: 'A||', onEdit: (ep, page, k) => { if (k === 1) boot({ browser, account: 'B||' }); } });
  p.set({ ...REAL, oldest: '4', size: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.match(p.status(), /^錯誤：.*換過帳號或頻道.*已移除 2 部/);
  const browser2 = newBrowser();
  const q = boot({ browser: browser2, account: 'A||' });
  q.ctx.confirm = () => { boot({ browser: browser2, account: 'B||' }); return true; };
  q.set({ ...REAL, oldest: '2', ask: true });
  await q.$('del').onclick();
  assert.equal(q.sent.length, 0);
});

test('同一個帳號開好幾個分頁：照常能刪', async () => {
  const browser = newBrowser();
  const same = boot({ browser });
  boot({ browser });
  same.set({ ...REAL, oldest: '2' });
  await same.$('del').onclick();
  assert.equal(same.sent.length, 1, same.status());
});

// 移除無法復原：確認不了帳號就不送出，並說明原因
test('讀不到這個分頁的帳號：不刪；載入後才讀得到的話照常能刪，不必重新整理', async () => {
  for (const account of [null, undefined, '||', ' ']) {
    const p = boot(account === undefined ? {} : { account });
    if (account === undefined) p.page.account = undefined;
    p.set({ ...REAL, oldest: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 0, String(account));
    assert.match(p.status(), /^錯誤：讀不到這個分頁登入的 YouTube 帳號.*不送出刪除.*重新整理/);
    await p.$('prev').onclick();
    assert.match(p.status(), /符合 2 部.*注意：現在無法確認 YouTube 帳號，不能刪除/);
    p.page.account = 'A||';
    await p.$('del').onclick();
    assert.equal(p.sent.length, 1, p.status());
  }
});

test('刪到一半變成讀不到帳號：後面的批次（包括重試）不送，說明已移除幾部', async () => {
  for (const statuses of [[], ['STATUS_SUCCEEDED', 'STATUS_FAILED']]) {
    const at = statuses.length || 1;
    const p = boot({ statuses, fast: true, onEdit: (ep, page, k) => { if (k === at) page.account = null; } });
    p.set({ ...REAL, oldest: '4', size: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, at);
    assert.match(p.status(), /^錯誤：讀不到這個分頁登入的 YouTube 帳號.*已停止，已移除 2 部/);
  }
});

test('之後打開的分頁讀不到帳號、或記不下帳號：早就開著的分頁不刪，重新整理後可以', async () => {
  const full = (browser) => ({ ...browser, localStorage: { ...browser.localStorage, setItem() { throw new Error('QuotaExceededError'); } } });
  for (const [later, why] of [[{ account: null }, /另一個 YouTube 分頁讀不到登入的帳號/], [{ account: 'B||', full: true }, /瀏覽器沒有存下帳號記號/]]) {
    const browser = newBrowser();
    const old = boot({ browser });
    old.set({ ...REAL, oldest: '2' });
    boot({ account: later.account, browser: later.full ? full(browser) : browser });
    await old.$('del').onclick();
    assert.equal(old.sent.length, 0);
    assert.match(old.status(), why);
    const again = boot({ browser });
    again.set({ ...REAL, oldest: '2' });
    await again.$('del').onclick();
    assert.equal(again.sent.length, 1, again.status());
  }
});

// A 的頁面先開始載入、但比較慢：換成 B 的分頁已經記下 B 之後，A 的腳本才執行
test('換帳號之前就開始載入的舊頁比較晚執行：不能把新帳號的記號蓋回去，舊頁不刪、新頁照常', async () => {
  for (const late of [false, true]) {
    const browser = newBrowser();
    const now = boot({ browser, account: 'B||' });
    // late：舊頁載入當下還讀不到帳號，之後才讀得到
    const old = boot({ browser, account: late ? null : 'A||', age: 5000 });
    old.page.account = 'A||';
    old.set({ ...REAL, oldest: '2' });
    await old.$('del').onclick();
    assert.equal(old.sent.length, 0);
    assert.match(old.status(), /^錯誤：.*換過帳號或頻道.*重新整理/);
    now.set({ ...REAL, oldest: '2' });
    await now.$('del').onclick();
    assert.equal(now.sent.length, 1, now.status());
  }
});

test('換帳號的分頁先轉址才拿到頁面：先後照送出頁面請求的時間算，不是照開始導覽的時間', async () => {
  const browser = newBrowser();
  // B：5 秒前開始導覽，轉址後 1 秒前才送出頁面請求；A：3 秒前就送出了，但比較晚執行
  const now = boot({ browser, account: 'B||', age: 5000, sentAt: 4000 });
  const old = boot({ browser, account: 'A||', age: 3000 });
  for (const [p, n] of [[old, 0], [now, 1]]) {
    p.set({ ...REAL, oldest: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, n, p.status());
  }
});

test('電腦時鐘往回調過：留下的帳號記號比現在還晚，不能害重新整理後的頁面一直不能用', async () => {
  const browser = newBrowser();
  browser.store.set('wlCleaner:account', JSON.stringify({ id: 'B||', at: Date.now() + 3600e3 }));
  const p = boot({ browser });
  p.set({ ...REAL, oldest: '2' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1, p.status());
});

test('帳號記號不見了或看不懂：不刪，重新整理後可以', async () => {
  for (const mark of [null, 'A||', '3', '{}']) {
    const browser = newBrowser(), p = boot({ browser });
    if (mark === null) browser.store.delete('wlCleaner:account'); else browser.store.set('wlCleaner:account', mark);
    p.set({ ...REAL, oldest: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 0, String(mark));
    const again = boot({ browser });
    again.set({ ...REAL, oldest: '2' });
    await again.$('del').onclick();
    assert.equal(again.sent.length, 1, again.status());
  }
});

test('匯出 CSV 時清單沒有載入完整：結果要說，不能讓人以為備份是完整的', async () => {
  for (const [continuation, re] of [[true, /^已匯出 5 部。注意：清單沒有載入完整/], [false, /^已匯出 5 部$/]]) {
    const p = boot({ continuation });
    Object.assign(p.ctx, { Blob, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} } });
    p.set({ watch: 'unseen' });
    await p.$('csv').onclick();
    assert.match(p.status(), re);
  }
});

// setVideoId 在不同清單之間會重複：上一份清單留下的那一部送到這份清單，會刪到沒選過的影片
test('換到別份清單、影片只換了一部分：上一份清單留下的失效影片（沒有清單欄位）不能送到新清單', async () => {
  const p = boot();
  delete p.rows[0].data.navigationEndpoint;
  p.pageClick();
  p.page.location.search = '?list=OTHER';
  p.rows.slice(1).forEach((r, i) => { r.data = video(i + 11, 'OTHER'); });
  p.pageClick();
  p.set({ ...REAL, kw: 'title' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：畫面上還是別份清單的影片/);
  // 換完之後照常；這份清單自己的失效影片也能刪
  p.rows[0].data = video(10, null);
  p.pageClick();
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => [e.playlistId, e.actions.length]), [['OTHER', 5]]);
});

test('最後一次點擊後才載入的失效影片，按上一頁換清單、影片只換了一部分：不能送到新清單', async () => {
  const p = boot();
  p.pageClick();
  // 捲到底多載入一部失效影片，沒有清單欄位
  p.rows.push(makeRow(video(5, null)));
  p.back('?list=OTHER');
  p.rows.slice(0, 5).forEach((r, i) => { r.data = video(i + 11, 'OTHER'); });
  // 按「刪除」本身也是一次點擊
  p.pageClick();
  p.set({ ...REAL, kw: 'title' });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：畫面上還是別份清單的影片/);
  // 換完之後照常；這份清單自己的失效影片也能刪
  p.rows[5].data = video(10, null);
  p.pageClick();
  await p.$('del').onclick();
  assert.deepEqual(p.sent.map((e) => [e.playlistId, e.actions.length]), [['OTHER', 6]]);
});

// 匯出常被當成刪除前的備份：混到另一個帳號的影片、或根本是別人的清單，不能說「已匯出」
test('載入途中別的分頁換了帳號：匯出與預覽都停下並說明，不產生檔案；確認不了帳號時照常匯出但要註明', async () => {
  for (const [account, id, re] of [
    ['B||', 'csv', /^錯誤：.*換過帳號或頻道.*重新整理/],
    ['B||', 'prev', /^錯誤：.*換過帳號或頻道.*重新整理/],
    [null, 'csv', /^已匯出 6 部。注意：現在無法確認 YouTube 帳號/],
  ]) {
    const browser = newBrowser();
    let pages = 1, files = 0;
    const p = boot({ browser, continuation: () => pages > 0, onLoad: (rows) => { pages--; rows.push(makeRow(video(5))); boot({ browser, account }); } });
    Object.assign(p.ctx, { Blob, URL: { createObjectURL: () => { files++; return 'blob:x'; }, revokeObjectURL() {} } });
    p.set({ watch: 'unseen' });
    await p.$(id).onclick();
    assert.match(p.status(), re);
    assert.equal(files, account ? 0 : 1);
    assert.equal(p.rows.filter((r) => r.style.outline).length, account ? 0 : 6);
  }
});

test('載入途中換了帳號：刪除不跳確認框就停下', async () => {
  const browser = newBrowser();
  let pages = 1, asked = 0;
  const p = boot({ browser, continuation: () => pages > 0, onLoad: (rows) => { pages--; rows.push(makeRow(video(5))); boot({ browser, account: 'B||' }); } });
  p.ctx.confirm = () => { asked++; return true; };
  p.set({ ...REAL, watch: 'unseen', ask: true });
  await p.$('del').onclick();
  assert.equal(asked, 0);
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：.*換過帳號或頻道/);
});

// 新頁要等 document_idle 才跑主程式，常要好幾秒；這段時間舊分頁也要知道有新頁、帳號還不確定
test('換了帳號的新頁還在載入：舊分頁的下一批不送，等新頁讀得到帳號就停下並說明', async () => {
  for (const how of ['讀到新帳號', '一直沒載入完']) {
    const browser = newBrowser();
    let tab;
    const p = boot({ browser, onEdit: (ep, page, k) => { if (k === 1) tab = boot({ browser, account: null, loading: true }); } });
    p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
    const pr = p.$('del').onclick();
    if (how === '讀到新帳號') setTimeout(() => { tab.page.account = 'B||'; tab.mutate(); }, 2);
    await pr;
    assert.equal(p.sent.length, 1, how);
    assert.match(p.status(), how === '讀到新帳號' ? /^錯誤：.*換過帳號或頻道.*已移除 2 部/ : /^錯誤：.*還沒載入完.*已移除 2 部/);
  }
});

test('確認框開著時換了帳號、新頁還在載入：一批都不送', async () => {
  const browser = newBrowser();
  const p = boot({ browser });
  p.ctx.confirm = () => { boot({ browser, account: null, loading: true }); return true; };
  p.set({ oldest: '4', gap: '0', dry: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
});

test('刪除途中開了同一個帳號的新頁：等它讀得到帳號就接著刪完，不必重新整理', async () => {
  for (const by of ['mutate', 'idle']) {
    const browser = newBrowser();
    let tab;
    const p = boot({ browser, onEdit: (ep, page, k) => { if (k === 1) { tab = boot({ browser, account: null, loading: true }); setTimeout(() => { tab.page.account = 'A||'; tab[by](); }, 2); } } });
    p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 2, by);
    assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
  }
});

test('等新頁確認帳號時按停止：立刻停下，不送下一批', async () => {
  const browser = newBrowser();
  const p = boot({ browser, onEdit: (ep, page, k) => { if (k === 1) boot({ browser, account: null, loading: true }); } });
  // 等待上限不要縮短，才測得出是停止叫醒的
  p.ctx.setTimeout = (fn, ms) => { if (ms === 30000) { setImmediate(() => p.$('stop').onclick()); return setTimeout(() => {}, 0); } return setTimeout(fn, Math.min(ms, 100)); };
  p.set({ oldest: '4', size: '2', gap: '0', dry: false, ask: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1);
  assert.match(p.ctx.sessionStorage.wlCleanerMsg ?? p.status(), /^已停止，移除 2 部/);
});

test('換帳號前就要的舊頁還在載入：不能蓋掉新帳號的記號，新頁照常能刪', async () => {
  const browser = newBrowser();
  const now = boot({ browser, account: 'B||' });
  const old = boot({ browser, account: null, age: 5000, loading: true });
  old.page.account = 'A||';
  old.mutate();
  now.set({ oldest: '1', gap: '0', dry: false, ask: false });
  await now.$('del').onclick();
  assert.equal(now.sent.length, 1);
});

// 真的 Chrome：確認框開著時這個分頁整個停住，別的分頁改的 localStorage 要等關掉之後、再處理到通知才讀得到
test('確認框開著時別的分頁換了帳號：剛關掉時讀到的還是舊記號，也不能送出', async () => {
  const browser = newBrowser();
  const p = boot({ browser });
  p.ctx.confirm = () => {
    const stale = new Map(browser.store);
    p.ctx.localStorage = { ...browser.localStorage, getItem: (k) => stale.get(k) ?? null };
    setTimeout(() => { p.ctx.localStorage = browser.localStorage; }, 20);
    boot({ browser, account: 'B||' });
    return true;
  };
  p.set({ oldest: '4', gap: '0', dry: false });
  await p.$('del').onclick();
  assert.equal(p.sent.length, 0);
  assert.match(p.status(), /^錯誤：.*換過帳號或頻道.*已移除 0 部/);
});

test('確認框開著時別的分頁改了這份清單：框裡列的已經不準，不刪', async () => {
  const browser = newBrowser();
  const other = boot({ browser }), p = boot({ browser });
  p.ctx.confirm = () => {
    other.userEdit({ playlistId: 'WL', actions: [{ action: 'ACTION_REMOVE_VIDEO', setVideoId: 's4' }] }, succeeded);
    return true;
  };
  p.set({ ...REAL, keep: '2', ask: true });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：確認框開著時清單被修改過，沒有刪除任何影片/);
});

test('載入途中改了篩選條件：不照舊條件刪，再按一次照新的條件', async () => {
  let pages = 1;
  const p = boot({ continuation: () => pages > 0, onLoad: (rows) => {
    pages--;
    p.set({ nokw: 'title 0' });
    rows.push(makeRow(video(5)));
  } });
  p.set({ ...REAL, watch: 'unseen' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), []);
  assert.match(p.status(), /^錯誤：篩選條件在載入途中改過，沒有刪除任何影片/);
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s1', 's2', 's3', 's4', 's5']);
});

// 在 YouTube Music 或 Google 帳號頁換帳號時沒有新的 www.youtube.com 分頁，看不到記號，只有回應裡的帳號看得出來
const servedBy = (datasyncId, status = 'STATUS_SUCCEEDED') => ({ status, responseContext: { mainAppWebResponseContext: { datasyncId } } });
test('沒有別的分頁留下記號、但回應說是另一個帳號處理的：這一批之後不再送，也不重試', async () => {
  for (const status of ['STATUS_SUCCEEDED', 'STATUS_FAILED']) {
    const p = boot({ reply: () => servedBy('B||', status) });
    p.set({ ...REAL, oldest: '4', size: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 1, status);
    assert.match(p.status(), /^錯誤：.*換過帳號或頻道.*已停止.*之前已移除 0 部/);
    assert.match(p.status(), status === 'STATUS_FAILED' ? /這一批沒有移除/ : /可能移除了那個帳號清單裡的影片/);
  }
  // 只有一批時也不能報成「完成」
  const once = boot({ reply: () => servedBy('B||') });
  once.set({ ...REAL, oldest: '2' });
  await once.$('del').onclick();
  assert.match(once.status(), /^錯誤：.*換過帳號或頻道/);
  const same = boot({ reply: () => servedBy('A||') });
  same.set({ ...REAL, oldest: '4', size: '2' });
  await same.$('del').onclick();
  assert.equal(same.sent.length, 2, same.status());
});

test('載入下一頁的回應說是另一個帳號：一批都不送，頁面照樣拿得到回應', async () => {
  for (const [served, count] of [['B||', 0], ['A||', 1]]) {
    let pages = 1, got;
    const p = boot({ continuation: () => pages > 0, onLoad: async (rows) => {
      pages--;
      got = await (await p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false')).json();
      setTimeout(() => rows.push(makeRow(video(5))), 1);
    }, browse: () => servedBy(served) });
    p.set({ ...REAL, oldest: '6' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, count, p.status());
    assert.equal(got.responseContext.mainAppWebResponseContext.datasyncId, served);
  }
});

test('「刪除最舊 0 部」「長度小於 0 分鐘」：照字面一部都不選，不能當成不限而選到更多', async () => {
  const cases = [
    [{ oldest: '0' }, /「刪除最舊 N 部」填 0 不會選到任何影片/],
    [{ shorter: '0' }, /「長度小於 N 分鐘」填 0 不會選到任何影片/],
  ];
  for (const [input, msg] of cases) {
    const p = boot();
    // 另外有一個全部都符合的條件
    p.set({ ...REAL, watch: 'unseen', ...input });
    await p.$('del').onclick();
    assert.deepEqual(ids(p), [], JSON.stringify(input));
    assert.match(p.status(), msg);
  }
  // 留白（包括只有空白）照常是不限；「保留最新 0 部」「長度大於 0 分鐘」本來就等於不限
  const p = boot();
  p.set({ ...REAL, watch: 'unseen', oldest: ' ', shorter: '', keep: '0', longer: '0' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s0', 's1', 's2', 's3', 's4']);
});

test('按刪除之前自己捲動載入的回應就說是另一個帳號：一批都不送；同一個帳號照常', async () => {
  for (const [served, want] of [['B||', []], ['A||', ['s0', 's1', 's2', 's3', 's4', 's5']]]) {
    const p = boot({ browse: () => servedBy(served) });
    // 使用者捲到底，YouTube 自己載入下一頁
    const got = await (await p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false')).json();
    assert.equal(got.responseContext.mainAppWebResponseContext.datasyncId, served, '頁面照樣拿得到回應');
    p.rows.push(makeRow(video(5)));
    await new Promise((r) => setTimeout(r, 5));
    p.set({ ...REAL, watch: 'unseen' });
    await p.$('del').onclick();
    assert.deepEqual(ids(p), want, p.status());
    if (!want.length) assert.match(p.status(), /^錯誤：.*換過帳號或頻道/);
  }
});

test('回報失敗的那一批其實移除了一部分：之後再載入下一頁會跳過影片，「最舊 N 部」不能往後多選', async () => {
  for (const partial of [true, false]) {
    // 伺服器上最舊的 10 部，一頁 5 部，下一頁從已載入的位置接著給
    let live = Array.from({ length: 10 }, (_, i) => i), at = 5;
    const p = boot({ continuation: () => at < live.length, statuses: ['STATUS_FAILED'],
      onLoad: (rows) => setTimeout(() => { rows.push(...live.slice(at, at + 5).map((i) => makeRow(video(i)))); at += 5; }, 1),
      onEdit: (ep, page, k) => {
        if (k > 1) return;
        if (partial) live = live.filter((i) => i > 1);
        setTimeout(() => p.$('stop').onclick(), 20);
      } });
    p.set({ ...REAL, oldest: '4' });
    await p.$('del').onclick();
    assert.equal(p.status(), '已停止，移除 0 部。');
    // 不必再載入的話照常能重試；要載入更多才算得出來的不行
    p.set({ oldest: '7' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 1, p.status());
    assert.match(p.status(), /^錯誤：之前有一批移除失敗.*請重新整理頁面/);
  }
  const again = boot({ statuses: ['STATUS_FAILED'], onEdit: (ep, page, k) => { if (k === 1) setTimeout(() => again.$('stop').onclick(), 20); } });
  again.set({ ...REAL, oldest: '4' });
  await again.$('del').onclick();
  await again.$('del').onclick();
  assert.deepEqual(ids(again).slice(4), ['s0', 's1', 's2', 's3']);
});

test('換成最舊在前時影片先換好、「載入更多」還是舊排序的：不能拿它載入，否則後面接的是最新的影片', async () => {
  const make = (user) => {
    let page2 = false, renew;
    const load = (rows, page, cmd) => setTimeout(() => {
      // 舊指令接的是「最新在前」的第二頁
      page2 = true;
      rows.push(...(cmd.sortTo === 2 ? [5, 6, 7, 8, 9] : [14, 13, 12, 11, 10]).map((i) => makeRow(video(i))));
    }, 1);
    const p = boot({ sortIdx: 1, continuation: () => !page2, onLoad: load,
      staleNext: (fresh) => { renew = fresh; setTimeout(fresh, 3); }, onSort: (rows) => refill(rows, OLDEST) });
    refill(p.rows, [19, 18, 17, 16, 15]);
    if (user) {
      // 使用者自己用 YouTube 的選單換的，標籤和影片都換了，只剩「載入更多」還沒
      p.pageClick();
      p.chips[0].textContent = '新增日期（最舊）';
      refill(p.rows, OLDEST);
      setTimeout(() => { p.next.data = { continuationEndpoint: { loadMore: true, sortTo: 2 } }; }, 3);
    }
    p.set({ ...REAL, oldest: '8' });
    return p;
  };
  for (const user of [false, true]) {
    const p = make(user);
    await p.$('del').onclick();
    assert.ok(ids(p).every((id) => Number(id.slice(1)) < 8), `${user}：${ids(p)}`);
  }
});

test('別的分頁有一批回報失敗、其實移除了一部分：先前就開著的分頁「最舊 N 部」不能往後多選，重新整理後可以', async () => {
  let live = Array.from({ length: 10 }, (_, i) => i);
  const browser = newBrowser();
  const open = (opts) => {
    let at = 5;
    const p = boot({ browser, n: 0, continuation: () => at < live.length,
      onLoad: (rows) => setTimeout(() => { rows.push(...live.slice(at, at + 5).map((i) => makeRow(video(i)))); at += 5; }, 1), ...opts });
    p.rows.push(...live.slice(0, 5).map((i) => makeRow(video(i))));
    return p;
  };
  const early = open();
  const a = open({ statuses: ['STATUS_FAILED'], onEdit: () => {
    live = live.filter((i) => i > 1);
    setTimeout(() => a.$('stop').onclick(), 20);
  } });
  a.set({ ...REAL, oldest: '2' });
  await a.$('del').onclick();
  // 這個分頁打開時最舊的 7 部是 s0～s6；接著載入會跳過 s5、s6，變成選到 s7、s8
  early.set({ ...REAL, oldest: '7' });
  await early.$('del').onclick();
  assert.deepEqual(ids(early), []);
  assert.match(early.status(), /^錯誤：之前有一批移除失敗.*請重新整理頁面/);
  // 和順序無關的條件照常
  early.set({ oldest: '', kw: 'title 3' });
  await early.$('del').onclick();
  assert.deepEqual(ids(early), ['s3']);
  live = live.filter((i) => i !== 3);
  await new Promise((r) => setTimeout(r, 5));
  const fresh = open();
  fresh.set({ ...REAL, oldest: '6' });
  await fresh.$('del').onclick();
  assert.deepEqual(ids(fresh), ['s2', 's4', 's5', 's6', 's7', 's8']);
});

test('按下時 YouTube 自己正在載入舊排序的下一頁、比換排序晚回來：不能把它接在「最舊在前」後面當成最舊的刪掉', async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const cut of [false, true]) {
    let release;
    const old = new Promise((r) => { release = r; });
    const p = boot({ sortIdx: 1, onSort: (rows) => refill(rows, OLDEST), continuation: () => p.rows.length < 6,
      browse: async () => { await old; if (cut) throw new Error('斷線'); return {}; },
      // 舊的那一頁最晚在換好排序、接著載入時才回來
      onLoad: (rows) => { release(); setTimeout(() => rows.length < 6 && rows.push(...[5, 6, 7, 8, 9].map((i) => makeRow(video(i)))), 2); } });
    refill(p.rows, [19, 18, 17, 16, 15]);
    // 使用者捲到底，YouTube 送出下一頁的請求，回來後接在畫面上的清單後面
    p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', { method: 'POST', body: '{}' })
      .then(() => p.rows.push(...[14, 13, 12, 11, 10].map((i) => makeRow(video(i)))), () => {});
    p.set({ ...REAL, oldest: '8' });
    const going = p.$('del').onclick();
    await wait(20);
    release();
    await going;
    assert.deepEqual(ids(p), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `s${i}`), `${cut}：${p.status()}`);
  }
  // 一直沒有回來：不換排序也不刪，說明原因
  const log = [];
  const q = boot({ sortIdx: 1, onSort: sorter(log), browse: () => new Promise(() => {}) });
  refill(q.rows, NEWEST);
  q.ctx.fetch('https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: '{}' });
  q.set({ ...REAL, oldest: '2' });
  await q.$('del').onclick();
  assert.deepEqual([ids(q), log], [[], []]);
  assert.match(q.status(), /^錯誤：YouTube 還在載入清單/);
  // 等的時候按停止：立刻停下
  const going = q.$('del').onclick();
  q.$('stop').onclick();
  await going;
  assert.deepEqual([ids(q), log], [[], []]);
  assert.match(q.status(), /已停止，沒有刪除任何影片/);
});

test('回報失敗的那一批其實移除了一部分，離開清單再回來、YouTube 沿用舊的第一頁：再載入會跳過影片，「最舊 N 部」不能往後多選', async () => {
  let live = Array.from({ length: 15 }, (_, i) => i), at = 5;
  const p = boot({ continuation: () => at < live.length, statuses: ['STATUS_FAILED'],
    onLoad: (rows) => setTimeout(() => { rows.push(...live.slice(at, at + 5).map((i) => makeRow(video(i)))); at += 5; }, 1),
    onEdit: (ep, page, k) => {
      if (k > 1) return;
      live = live.filter((i) => i > 1);
      setTimeout(() => p.$('stop').onclick(), 20);
    } });
  p.set({ ...REAL, oldest: '10' });
  await p.$('del').onclick();
  assert.equal(p.status(), '已停止，移除 0 部。');
  // 點進影片再按上一頁：只剩一開始那一頁，下一頁接著舊的位置載入
  p.navigate('?v=v1&list=WL', '/watch');
  at = 5;
  refill(p.rows, OLDEST);
  p.navigate('?list=WL');
  await p.$('del').onclick();
  assert.equal(p.sent.length, 1, `多送了 ${ids(p).slice(10)}`);
  assert.match(p.status(), /^錯誤：之前有一批移除失敗.*請重新整理頁面/);
  // 只看內容的條件照常
  p.set({ oldest: '', kw: 'title 3' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p).slice(10), ['s3']);
});

test('使用者自己換成最舊在前、標籤和影片都換好了，但舊排序的下一頁還沒回來：不能把它當成最舊的刪掉', async () => {
  let release;
  const old = new Promise((r) => { release = r; }), log = [];
  const p = boot({ sortIdx: 1, onSort: sorter(log), continuation: () => p.rows.length < 6,
    browse: async () => { await old; return {}; },
    onLoad: (rows) => { release(); setTimeout(() => rows.length < 6 && rows.push(...[5, 6, 7, 8, 9].map((i) => makeRow(video(i)))), 2); } });
  refill(p.rows, [19, 18, 17, 16, 15]);
  p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse', { method: 'POST', body: '{}' })
    .then(() => p.rows.push(...[14, 13, 12, 11, 10].map((i) => makeRow(video(i)))));
  p.pageClick();
  p.next.data = { continuationEndpoint: { loadMore: true } };
  p.chips[0].textContent = '新增日期（最舊）';
  refill(p.rows, OLDEST);
  p.set({ ...REAL, oldest: '8' });
  const going = p.$('del').onclick();
  await new Promise((r) => setTimeout(r, 20));
  release();
  await going;
  assert.deepEqual(ids(p), [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `s${i}`), p.status());
});

// ---- 從 duet/wlc-a11y-ux 收進來的無障礙與操作提示
test('無障礙：每個欄位都包在有文字的 label 裡、ID 不重複；面板標明中文', () => {
  const { root } = boot();
  const labels = all(root).filter((e) => e.tagName === 'label');
  const controls = all(root).filter((e) => ['input', 'select'].includes(e.tagName));
  assert.ok(controls.length >= 13);
  for (const c of controls) {
    const l = labels.find((x) => all(x).includes(c));
    assert.ok(l?.children.some((k) => typeof k === 'string' && k.trim()), `${c.id} 沒有可讀的名稱`);
  }
  const used = all(root).map((e) => e.id).filter(Boolean);
  assert.equal(new Set(used).size, used.length, '有重複的 id');
  assert.equal(root.querySelector('details').lang, 'zh-Hant');
});

test('無障礙：執行中預覽／匯出／刪除標成停用、停止可用；結束後（含出錯）恢復', async () => {
  const p = boot({ continuation: true });
  const off = () => ['prev', 'csv', 'del', 'stop'].filter((id) => p.$(id).getAttribute('aria-disabled') === 'true');
  assert.deepEqual(off(), ['stop']);
  p.set({ watch: 'unseen' });
  const going = p.$('prev').onclick();
  assert.deepEqual(off(), ['prev', 'csv', 'del']);
  await going;
  assert.deepEqual(off(), ['stop']);
  p.set({ keep: '-5' });
  await p.$('prev').onclick();
  assert.deepEqual(off(), ['stop']);
});

test('無障礙：欄位填錯時那一格標成有誤、說明連到狀態列並取得焦點；改對後標記拿掉', async () => {
  const p = boot();
  for (const [id, bad, good] of [['keep', '-5', '2'], ['oldest', '0', '1'], ['shorter', '0', ''], ['size', '0.5', '50'], ['gap', '99999', '0']]) {
    p.set({ [id]: bad });
    await p.$('del').onclick();
    assert.match(p.status(), /^錯誤：「/, id);
    assert.deepEqual([p.$(id).getAttribute('aria-invalid'), p.$(id).getAttribute('aria-describedby'), p.$(id).focused], ['true', 'st', 1], id);
    p.set({ [id]: good });
    await p.$('prev').onclick();
    assert.deepEqual([p.$(id).getAttribute('aria-invalid'), p.$(id).getAttribute('aria-describedby')], [null, null], id);
  }
});

test('無障礙：在欄位裡打字的按鍵不往外傳（免得觸發 YouTube 快捷鍵），按鈕與勾選框上的不攔', () => {
  const { host, $ } = boot();
  const stopped = (type, target) => {
    let hit = false;
    for (const f of host.listeners[type] ?? []) f({ composedPath: () => [target], stopPropagation: () => { hit = true; } });
    return hit;
  };
  for (const type of ['keydown', 'keypress', 'keyup']) {
    assert.deepEqual(['kw', 'age', 'watch', 'prev', 'dry'].map((id) => stopped(type, $(id))), [true, true, true, false, false], type);
  }
});

test('面板記住收起狀態；localStorage 被封鎖時照預設展開、不出錯', () => {
  const browser = newBrowser();
  const details = (p) => p.root.querySelector('details');
  const toggle = (p, open) => { details(p).open = open; details(p).listeners.toggle.forEach((f) => f({ target: details(p) })); };
  const p = boot({ browser });
  assert.equal(details(p).open, true, '第一次是展開的');
  toggle(p, false);
  assert.equal(details(boot({ browser })).open, false, '下次打開仍是收起的');
  toggle(p, true);
  assert.equal(details(boot({ browser })).open, true);
  const blocked = newBrowser();
  const no = () => { throw new Error('封鎖'); };
  Object.assign(blocked.localStorage, { getItem: no, setItem: no, removeItem: no });
  const q = boot({ browser: blocked });
  assert.equal(details(q).open, true);
  assert.doesNotThrow(() => toggle(q, false));
});

// WCAG 相對亮度與對比
const lum = (hex) => {
  const full = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join('') : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
test('無障礙：顏色對比符合 WCAG 2.2 AA（文字 4.5、框線與焦點框 3），窄視窗不超出畫面', () => {
  const css = boot().root.querySelector('style').textContent;
  const pick = (re) => { const m = css.match(re); assert.ok(m, `CSS 找不到 ${re}`); return m[1]; };
  const panel = pick(/\.p \{[^}]*background: (#\w+)/), text = pick(/\.p \{[^}]*[^-]color: (#\w+)/), field = pick(/select \{[^}]*background: (#\w+)/);
  for (const [what, fg, bg, min] of [
    ['面板文字', text, panel, 4.5],
    ['說明與小標', pick(/small \{ color: (#\w+)/), panel, 4.5],
    ['欄位文字', text, field, 4.5],
    ['欄位提示字', pick(/::placeholder \{ color: (#\w+)/), field, 4.5],
    ['按鈕文字', text, pick(/button \{ background: (#\w+)/), 4.5],
    ['刪除鈕文字', text, pick(/button\.d \{ background: (#\w+)/), 4.5],
    ['欄位框線', pick(/border: 1px solid (#\w+)/), panel, 3],
    ['焦點框', pick(/:focus-visible \{ outline: 2px solid (#\w+)/), panel, 3],
    ['錯誤欄位框線', pick(/\[aria-invalid=true\] \{ border-color: (#\w+)/), panel, 3],
  ]) {
    const c = contrast(fg, bg);
    assert.ok(c >= min, `${what} ${fg} / ${bg} = ${c.toFixed(2)}，要 ≥ ${min}`);
  }
  assert.match(css, /width: min\(320px, calc\(100vw - 32px\)\)/);
});

test('模擬刪除的結果會說沒有真的刪、要怎麼真的刪；真的刪完不說', async () => {
  const p = boot();
  p.set({ oldest: '2', gap: '0' });
  await p.$('del').onclick();
  assert.match(p.status(), /^完成，模擬 2 部。沒有實際刪除；要真的刪除，請取消勾選「模擬（不實際刪除）」再按一次。$/);
  p.set(REAL);
  await p.$('del').onclick();
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
});

test('真的換了排序時，結果會說這個設定留在 YouTube 上；本來就是最舊在前就不說', async () => {
  const p = boot({ sortIdx: 1, onSort: sorter() });
  refill(p.rows, NEWEST);
  p.set({ oldest: '2' });
  await p.$('prev').onclick();
  assert.match(p.status(), /符合 2 部.*清單排序已切成「新增日期（最舊）」/s);
  await p.$('prev').onclick();
  assert.doesNotMatch(p.status(), /清單排序已切成/);
});

test('YouTube 拒絕這批（HTTP 400、404 等）：重試也不會成功，馬上停下並說怎麼接著刪；408、5xx 照舊重試', async () => {
  for (const http of [400, 404]) {
    const p = boot({ https: [http], reply: () => ({ error: { code: http } }), fast: true });
    p.set({ ...REAL, oldest: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 1, String(http));
    assert.match(p.status(), new RegExp(`^錯誤：YouTube 拒絕了刪除請求（HTTP ${http}）.*已移除 0 部.*重新整理頁面`), String(http));
  }
  for (const http of [408, 503]) {
    const p = boot({ https: [http], reply: (ep, k) => (k === 1 ? { error: { code: http } } : { status: 'STATUS_SUCCEEDED' }), fast: true });
    p.set({ ...REAL, oldest: '2' });
    await p.$('del').onclick();
    assert.equal(p.sent.length, 2, String(http));
  }
});

// ---- 2026-12-28：清單本來就是最舊在前，YouTube 收到同一個排序不重新載入
// 比較像真的 YouTube：畫面一變就通知 MutationObserver（其他測試只在等待到期時才檢查）；每份清單在伺服器上各有自己的排序設定；換排序和刪除一樣走 edit_playlist，回應裡帶新的清單內容，畫面晚一點才換。
// lists：各清單目前的排序（鍵是清單 ID）；same：送了和目前一樣的排序時，'silent' 連請求都不送、'ack' 只回成功、'reload' 照樣重新載入；
// chip：排序標籤，null 是讀不到；render(draw, k)：第 k 次換排序的畫面什麼時候換；extra(k)：第 k 次換排序的回應多帶什麼；
// deaf：YouTube 不理會的排序選項；blind：回應裡看不到清單內容（YouTube 改了格式）；page：畫面只有前幾部（長清單的第一頁）；lag：換排序的回應要幾毫秒才到
const ORDER = {
  '新增日期（最舊）': (ids) => ids,
  '新增日期（最新）': (ids) => ids.toReversed(),
  // 第一部剛好和最舊在前相同
  '發布日期（最舊）': ([a, ...rest]) => [a, ...rest.toReversed()],
  '手動': (ids) => [...ids.slice(2), ...ids.slice(0, 2)],
};
const [OLD, NEW] = ['新增日期（最舊）', '新增日期（最新）'];
function tube({ lists = { WL: OLD }, n = 5, same = 'silent', chip = null, render = (draw) => draw(), extra = () => ({}), deaf = [], blind = false, page = n, lag = 0, patience = 25, onEdit, ...rest } = {}) {
  const server = structuredClone(lists), log = [], all5 = Array.from({ length: n }, (_, i) => i);
  let renew = () => {}, k = 0;
  const content = (pid) => ORDER[server[pid]](all5).slice(0, page).map((i) => video(i, pid));
  const show = (list) => { p.rows.splice(0, p.rows.length, ...list.map((d) => makeRow(d))); p.mutate(); };
  const draw = (pid) => { renew(); show(content(pid)); };
  const p = boot({
    n: 0, chip, patience, staleNext: (fresh) => { renew = fresh; }, onEdit: (ep, page, i) => onEdit?.(p, ep, i),
    onSort: (rows, page, title) => {
      const pid = new URLSearchParams(page.location.search).get('list');
      log.push(title);
      if (deaf.includes(title) || (server[pid] === title && same === 'silent')) return;
      const again = server[pid] === title && same === 'ack', turn = ++k;
      server[pid] = title;
      // 換好的內容在這時就定了，之後再換排序不影響已經送出的回應
      const list = content(pid), fresh = renew;
      p.userEdit(
        { playlistId: pid, actions: [setOrder(title)] },
        new Promise((r) => setTimeout(r, lag, { status: 'STATUS_SUCCEEDED', ...extra(turn), ...(!again && !blind && { onResponseReceivedActions: [{ reloadContinuationItemsCommand: { continuationItems: list.map((d) => ({ playlistVideoRenderer: d })) } }] }) })),
      ).then(() => { if (!again) render(() => { fresh(); show(list); }, turn); });
    },
    ...rest,
  });
  draw('WL');
  // 在 YouTube 裡點到另一份清單：瀏覽器先發 navigate，再換網址，影片換好後 YouTube 才說導覽完成。chips 不傳就是標籤還留著上一份清單的
  const go = (pid, { chips } = {}) => {
    p.pageClick();
    p.back(`?list=${pid}`);
    draw(pid);
    if (chips) p.chips.splice(0, p.chips.length, ...chips.map((t) => Object.assign(new El('chip-view-model'), { textContent: t })));
    p.navigate(`?list=${pid}`);
  };
  return Object.assign(p, { server, log, go, draw, show });
}
const del = async (p, o = {}) => { p.set({ ...REAL, oldest: '2', ...o }); await p.$('del').onclick(); return ids(p); };

for (const same of ['silent', 'ack', 'reload']) {
  test(`清單本來就是最舊在前、讀不到排序標籤、YouTube 收到同一個排序（${same}）：切到最新再切回來確認後照常刪，不會逾時`, async () => {
    const p = tube({ same });
    assert.deepEqual(await del(p), ['s0', 's1'], p.status());
    assert.deepEqual(p.log, [OLD, NEW, OLD]);
    assert.equal(p.server.WL, OLD, '排序設定照原樣留著');
    assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
  });
}

test('排序標籤還寫著別的排序、其實上次已經換成最舊在前（標籤沒跟著變）：一樣確認後照常刪', async () => {
  const p = tube({ chip: NEW });
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
});

for (const chip of [null, OLD]) {
  test(`連續切兩份都是最舊在前的清單（排序標籤：${chip ?? '讀不到'}）：兩份都能確認，刪的是各自最舊的`, async () => {
    const p = tube({ lists: { WL: OLD, PL2: OLD }, chip });
    p.set({ oldest: '2' });
    await p.$('prev').onclick();
    assert.match(p.status(), /符合 2 部/);
    p.go('PL2');
    assert.deepEqual(await del(p), ['s0', 's1'], p.status());
    assert.deepEqual(p.sent.map((e) => e.playlistId), ['PL2']);
  });
}

test('切到別份清單、影片換好了但排序標籤還是上一份的「最舊」：新清單其實是最新在前，不能照標籤刪到最新的', async () => {
  const p = tube({ lists: { WL: OLD, PL2: NEW }, chip: OLD });
  p.go('PL2');
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  assert.deepEqual(p.log, [OLD]);
});

test('排序標籤的元件被兩份清單輪流用過：回到第一份時也不信它', async () => {
  const p = tube({ lists: { WL: NEW, PL2: OLD }, chip: NEW });
  p.go('PL2');
  p.chips[0].textContent = OLD;
  p.go('WL');
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
});

test('切到別份清單、排序標籤是新的元件：可以信，不必多切一次', async () => {
  const p = tube({ lists: { WL: NEW, PL2: OLD }, chip: NEW });
  p.go('PL2', { chips: [OLD] });
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  assert.deepEqual(p.log, []);
});

test('確認過最舊在前之後，自己捲動、YouTube 正在載入下一頁時按刪除：不會逾時', async () => {
  let arrive;
  const p = tube({ chip: OLD, browse: () => new Promise((r) => { arrive = r; }) });
  p.set({ oldest: '2' });
  await p.$('prev').onclick();
  const going = p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse');
  const pressed = del(p);
  setTimeout(() => arrive({}), 10);
  assert.deepEqual(await pressed, ['s0', 's1'], p.status());
  await going;
});

test('只有一部影片、YouTube 不重新載入：沒有順序可言，照常刪', async () => {
  const p = tube({ n: 1 });
  assert.deepEqual(await del(p, { oldest: '1' }), ['s0'], p.status());
});

// 以下都是「不該刪」：放寬之後仍然要有看得到的證據
const UNSURE = /^錯誤：無法確認清單是不是「最舊在前」，沒有刪除任何影片/;
test('其實是最新在前、YouTube 兩個排序都不理會：不刪，並說怎麼處理', async () => {
  const p = tube({ lists: { WL: NEW }, deaf: [OLD, NEW] });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), UNSURE);
  assert.match(p.status(), /選「新增日期（最新）」.*重新整理/, '改成最舊的話 YouTube 又不會重新載入，會再卡一次');
});

test('其實是最新在前、只有「最舊」不理會：不刪', async () => {
  for (const same of ['silent', 'reload']) {
    const p = tube({ lists: { WL: NEW }, deaf: [OLD], same });
    assert.deepEqual(await del(p), [], same);
    assert.match(p.status(), /^錯誤：.*沒有刪除任何影片/, same);
  }
});

test('其實是手動排序、「最舊」不理會：切到最新後切不回來，不刪，並說排序可能停在最新', async () => {
  const p = tube({ lists: { WL: '手動' }, deaf: [OLD] });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), /^錯誤：.*沒有刪除任何影片.*「新增日期（最新）」/);
});

test('其實是最新在前、畫面每次都慢一拍才換成上一個排序的結果：順序看起來有跟著變也不能信', async () => {
  // 第一次「最舊」的畫面拖到送出「最新」之後才換，「最新」的又拖到第二次「最舊」之後：每一步都像有反應，其實差一拍
  let late = () => {};
  const p = tube({ lists: { WL: NEW }, render: (draw) => { const now = late; late = draw; now(); } });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), /^錯誤：.*沒有刪除任何影片/);
});

test('確認排序時畫面換了、卻沒有看到 YouTube 的回應：對不上是哪一個指令的結果，不刪', async () => {
  // 第一次「最舊」沒有反應，之後畫面自己照著變，但沒有任何請求經過
  let k = 0;
  const p = boot({ chip: null, patience: 25, onSort: (rows, page, title) => { if (++k > 1) sorter()(rows, page, title); } });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), UNSURE);
});

test('確認到一半使用者自己換成別的排序、第一部剛好相同：不刪', async () => {
  // 第二次「最舊」換好的同時，使用者選了「發布日期（最舊）」；YouTube 對同一個排序有沒有重新載入，走的確認方式不同
  for (const [same, at] of [['silent', 2], ['reload', 3]]) {
    const p = tube({ same, render: (draw, k) => {
      draw();
      if (k === at) { p.server.WL = '發布日期（最舊）'; p.draw('WL'); }
    } });
    assert.deepEqual(await del(p), [], same);
    assert.match(p.status(), /^錯誤：.*沒有刪除任何影片/, same);
  }
});

test('按下時使用者自己選的排序還在載入，換好後 YouTube 不理會「最舊」：那次變化不是我們換的，不能當成換好了', async () => {
  let arrive;
  const p = tube({ lists: { WL: NEW }, deaf: [OLD, NEW], browse: () => new Promise((r) => { arrive = r; }) });
  const going = p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse');
  const pressed = del(p);
  setTimeout(() => { p.server.WL = '手動'; p.draw('WL'); arrive({}); }, 10);
  assert.deepEqual(await pressed, []);
  assert.match(p.status(), UNSURE);
  await going;
});

test('確認排序途中換了帳號（回應說是另一個帳號）：不刪', async () => {
  const p = tube({ extra: (k) => (k === 1 ? { responseContext: { mainAppWebResponseContext: { datasyncId: 'B||' } } } : {}) });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), /^錯誤：這個分頁打開之後，瀏覽器的 YouTube 換過帳號或頻道/);
});

test('確認排序途中切到別份清單、或按停止：不刪', async () => {
  for (const [what, act, msg] of [
    ['切走', (p) => p.go('PL2'), /沒有刪除任何影片/],
    ['網址先變', (p) => { p.back('?list=PL2'); p.draw('PL2'); }, /^錯誤：已離開原本的清單，沒有刪除任何影片/],
    ['停止', (p) => p.$('stop').onclick(), /^錯誤：已停止，沒有刪除任何影片/],
  ]) {
    for (const at of [1, 2]) {
      const p = tube({ lists: { WL: OLD, PL2: NEW }, render: (draw, k) => { draw(); if (k === at) act(p); } });
      assert.deepEqual(await del(p), [], `${what} ${at}`);
      assert.match(p.status(), msg, `${what} ${at}`);
    }
  }
});

test('切回最舊時畫面沒有換、停在最新在前（伺服器上已經是最舊，再送也不理會）：不刪；再按一次就換得過來，刪的是最舊的', async () => {
  const p = tube({ render: (draw, k) => { if (k !== 2) draw(); } });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), /^錯誤：.*沒有刪除任何影片/);
  assert.deepEqual([p.server.WL, p.rows[0].data.setVideoId], [OLD, 's4']);
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
});

test('確認到一半使用者用 YouTube 的選單換了別的排序（有請求、畫面也換好了）：不刪', async () => {
  for (const [start, at] of [[OLD, 2], [NEW, 2]]) {
    const p = tube({ lists: { WL: start }, render: (draw, k) => {
      draw();
      if (k !== at) return;
      p.server.WL = '發布日期（最舊）';
      const list = [0, 4, 3, 2, 1].map((i) => video(i));
      p.userEdit({ playlistId: 'WL', actions: [setOrder('發布日期（最舊）')] },
        { status: 'STATUS_SUCCEEDED', contents: list.map((d) => ({ playlistVideoRenderer: d })) });
      p.draw('WL');
    } });
    if (start === NEW) {
      // 伺服器和畫面對不起來：畫面是最新在前，伺服器已經是最舊，第一次「最舊」就沒有反應
      p.server.WL = OLD;
    }
    assert.deepEqual(await del(p), [], start);
    assert.match(p.status(), /^錯誤：.*沒有刪除任何影片/, start);
  }
});

test('按下時自己選的排序還在載入，換好後「最舊」只是重新載入、順序沒變：那次變化不是我們換的，不能當成換好了', async () => {
  // 排序指令沒有生效，只會把目前的順序重新載入一次
  let arrive;
  const p = boot({ chip: null, patience: 25, browse: () => new Promise((r) => { arrive = r; }), onSort: (rows) => refill(rows, rows.map((e) => +e.data.setVideoId.slice(1))) });
  refill(p.rows, NEWEST);
  const going = p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse');
  const pressed = del(p);
  setTimeout(() => { refill(p.rows, [2, 3, 4, 0, 1]); arrive({}); }, 10);
  assert.deepEqual(await pressed, []);
  assert.match(p.status(), UNSURE);
  await going;
});

test('剛用 YouTube 的選單選了「最新」就按刪除，它的畫面比我們的指令晚換：不能把它當成「換成最舊在前」', async () => {
  // late：使用者選的「最新」的回應到了之後，畫面隔幾毫秒才換；我們的指令的回應或畫面可能比它更晚，或 YouTube 沒有理會。
  // 長清單的第一頁兩邊沒有共同的影片
  for (const n of [5, 20]) for (const late of [1, 6, 12]) for (const slow of [{ render: (draw) => setTimeout(draw, 15) }, { lag: 15 }, { lag: 15, blind: true }, { deaf: [OLD] }]) {
    const p = tube({ n, page: 5, ...slow });
    p.server.WL = NEW;
    const newest = Array.from({ length: 5 }, (_, i) => video(n - 1 - i));
    p.userEdit({ playlistId: 'WL', actions: [setOrder(NEW)] },
      { status: 'STATUS_SUCCEEDED', contents: slow.blind ? [] : newest.map((d) => ({ playlistVideoRenderer: d })) })
      .then(() => setTimeout(() => p.show(newest), late));
    const what = `${n} 部、晚 ${late} 毫秒、${Object.keys(slow)}`;
    assert.ok((await del(p)).every((id) => ['s0', 's1'].includes(id)), `${what}：${ids(p)}`);
  }
});

test('確認排序時每次都有重新載入、但看不到回應內容，最後一步被換成第一部剛好相同的別種排序：不刪', async () => {
  const orders = [OLDEST, NEWEST, [0, 4, 3, 2, 1]];
  const p = boot({ chip: null, onSort: (rows) => refill(rows, orders.shift()) });
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), UNSURE);
});

test('長清單（第一頁兩頭沒有共同的影片）：本來就是最舊在前、或從最新換過來，都照常刪', async () => {
  for (const start of [OLD, NEW]) {
    const p = tube({ lists: { WL: start }, n: 20, page: 5 });
    assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  }
});

test('換排序的回應裡有幾部沒有顯示在畫面上：順序對得上就算換好，不會因此卡住', async () => {
  for (const start of [NEW, OLD]) {
    // 中間那一部不管怎麼排都不顯示
    const p = tube({ lists: { WL: start }, render: (draw) => { draw(); p.rows.splice(2, 1); p.mutate(); } });
    p.rows.splice(2, 1);
    assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  }
});

// ---- 隨機情境（排序）：清單原本的排序、標籤準不準、YouTube 理不理會同一個排序、回應與畫面各慢多少都隨機；
// 途中使用者自己換排序、捲動載入、切到別份清單。不管怎麼組合，送出的每一部都必須真的是那份清單最早加入的 N 部
async function randomSort(seed) {
  const rand = rng(seed), int = (n) => Math.floor(rand() * n), chance = (x) => rand() < x, pick = (a) => a[int(a.length)];
  const titles = Object.keys(ORDER), n = 1 + int(14), page = 2 + int(6), want = 1 + int(3), trace = [];
  const lists = { WL: pick(titles), PL2: pick(titles) };
  // 沒有人干擾、YouTube 也會理會不同的排序：一定要刪得成
  const calm = chance(0.4), chips = chance(0.5);
  const act = (f) => setTimeout(f, int(60));
  const p = tube({
    n, page: Math.min(n, page), lists, same: pick(['silent', 'ack', 'reload']), chip: chips ? lists.WL : null,
    lag: int(8), render: (draw) => (chance(0.3) ? draw() : setTimeout(draw, int(calm ? 6 : 25))),
    deaf: calm || chance(0.7) ? [] : [pick([OLD, NEW])],
    browse: () => new Promise((r) => setTimeout(r, int(20), {})), patience: 80,
  });
  const choose = (title) => {
    // 使用者打開 YouTube 的排序選單選一個：標籤和影片誰先變不一定
    const pid = new URLSearchParams(p.page.location.search).get('list');
    p.pageClick();
    trace.push(`選 ${pid} ${title}`);
    p.server[pid] = title;
    const list = ORDER[title](Array.from({ length: n }, (_, i) => i)).slice(0, page).map((i) => video(i, pid));
    const here = () => p.page.location.search === `?list=${pid}`;
    if (chips) setTimeout(() => { if (here()) p.chips[0].textContent = title; }, int(10));
    p.userEdit({ playlistId: pid, actions: [setOrder(title)] },
      new Promise((r) => setTimeout(r, int(10), { status: 'STATUS_SUCCEEDED', contents: list.map((d) => ({ playlistVideoRenderer: d })) })))
      .then(() => setTimeout(() => { if (here()) p.show(list); }, int(10)));
  };
  if (chance(0.4)) {
    if (chance(0.5)) { p.set({ oldest: '1' }); await p.$('prev').onclick(); }
    // 標籤有時留著上一份清單的、有時換成新的元件
    p.go('PL2', chips && chance(0.5) ? { chips: [p.server.PL2] } : {});
    trace.push('切到 PL2');
  }
  if (!calm) {
    if (chance(0.4)) choose(pick(titles));
    if (chance(0.3)) act(() => choose(pick(titles)));
    if (chance(0.3)) p.ctx.fetch('https://www.youtube.com/youtubei/v1/browse');
    if (chance(0.15)) act(() => p.go('PL2'));
  }
  p.set({ ...REAL, oldest: String(want) });
  for (let k = 0; k < 2 && !p.page.location.reloaded; k++) await p.$('del').onclick();
  const wrong = ids(p).filter((id) => +id.slice(1) >= want);
  const stuck = calm && ids(p).length !== Math.min(want, n, page);
  return { sent: ids(p).length, bad: wrong.length || stuck ? [`seed ${seed}：${JSON.stringify({ lists, n, page, want, chips, calm, trace, log: p.log, sent: p.sent, status: p.status() })}`] : [] };
}
test('隨機情境（排序）：刪的永遠是真正最早加入的 N 部；沒有干擾時一定刪得成', async () => {
  // 要多跑：WLC_ROUNDS=5000 WLC_SEED=1000 node --test --test-name-pattern=排序 tests/panel.test.js
  const first = Number(process.env.WLC_SEED ?? 1), rounds = Number(process.env.WLC_ROUNDS ?? 200), all = [];
  for (let at = 0; at < rounds; at += 40) {
    all.push(...await Promise.all(Array.from({ length: Math.min(40, rounds - at) }, (_, i) => randomSort(first + at + i))));
  }
  const bad = all.flatMap((r) => r.bad);
  assert.equal(bad.length, 0, `${bad.length} 個問題，前幾個：\n${bad.slice(0, 5).join('\n')}`);
  assert.ok(all.filter((r) => r.sent).length > rounds / 3, '情境要真的跑到刪除');
});

test('YouTube 改了回應格式、看不到清單內容：從最新換成最舊照常能用；本來就是最舊時確認不了，不刪並說怎麼處理', async () => {
  const p = tube({ lists: { WL: NEW }, blind: true });
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  const q = tube({ blind: true });
  assert.deepEqual(await del(q), []);
  assert.match(q.status(), UNSURE);
  // 照提示選「最新」再重新整理，就是上面那種情況
});

test('換排序後影片一部一部出現：等大半都在了才算換好，不會只選到先出現的', async () => {
  const p = tube({ lists: { WL: NEW }, render: (draw) => {
    draw();
    const rest = p.rows.splice(1);
    p.mutate();
    setTimeout(() => { p.rows.push(...rest); p.mutate(); }, 8);
  } });
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
});

test('帳號代號只差結尾的 ||（「A」和「A||」是同一個帳號）：不能當成換過帳號；品牌帳號（「頻道||A」）是另一份稍後觀看，照樣停下', async () => {
  const from = (id) => ({ status: 'STATUS_SUCCEEDED', responseContext: { mainAppWebResponseContext: { datasyncId: id } } });
  const p = boot({ account: 'A||', reply: () => from('A') });
  assert.deepEqual(await del(p, { oldest: '4', size: '2' }), ['s0', 's1', 's2', 's3'], p.status());
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 4 部。');
  // 兩個分頁讀到的寫法不同
  const browser = newBrowser();
  const old = boot({ browser, account: 'A' });
  boot({ browser, account: 'A||' });
  assert.deepEqual(await del(old), ['s0', 's1'], old.status());
  const brand = boot({ account: 'A||', reply: () => from('C||A') });
  assert.deepEqual(await del(brand, { oldest: '4', size: '2' }), ['s0', 's1'], '第一批的回應就說是別的頻道，之後不再送');
  assert.match(brand.status(), /^錯誤：YouTube 的回應顯示瀏覽器已經換過帳號或頻道/);
});

// ---- YouTube 新版版面。依據（別的專案從真的頁面擷取到的）：新版的影片列是 yt-lockup-view-model，連結帶著清單 ID 與 index=，
// 沒有 setVideoId；清單下方「推薦的播放清單」也用同一個元件，但連結沒有 index=。一部影片有縮圖、標題兩個連結
const link = (href, o = {}) => Object.assign(new El('a'), { href: `https://www.youtube.com${href}`, lockup: true, ...o });
const lockups = (from, to, list = 'WL', o) => Array.from({ length: to - from }, (_, k) => from + k)
  .flatMap((i) => [link(`/watch?v=v${i}&list=${list}&index=${i + 1}`, o), link(`/watch?v=v${i}&list=${list}&index=${i + 1}&pp=x`, o)]);

test('新版版面：整份清單都讀不到時直接說明是新版版面，不送排序、不刪，也不說成空清單或「不是可編輯的播放清單」', async () => {
  for (const menu of [true, false]) for (const lockup of [true, false]) {
    const log = [];
    const p = boot({ n: 0, chip: null, onSort: sorter(log) });
    if (!menu) p.sorts.length = 0;
    p.links.push(...lockups(0, 3, 'WL', { lockup }));
    for (const f of [{ oldest: '2' }, { oldest: '', kw: 'title' }]) {
      p.set({ ...REAL, ...f });
      await p.$('del').onclick();
      assert.match(p.status(), /^錯誤：.*新版版面.*沒有刪除任何影片/);
    }
    assert.deepEqual([ids(p), log], [[], []]);
  }
});

test('新版版面：舊版與新版的影片混在一起，「最舊」「保留最新」算不準就不刪；其他條件照常，並說有幾部沒檢查到', async () => {
  const p = boot();
  p.links.push(...lockups(5, 8));
  for (const f of [{ oldest: '2' }, { oldest: '', keep: '2' }]) {
    p.set({ ...REAL, ...f });
    await p.$('del').onclick();
    assert.deepEqual(ids(p), []);
    assert.match(p.status(), /^錯誤：清單裡有 3 部是 YouTube 新版版面的影片.*沒有刪除任何影片/);
  }
  p.set({ keep: '', kw: 'title 1' });
  await p.$('del').onclick();
  assert.deepEqual(ids(p), ['s1']);
  assert.match(p.ctx.sessionStorage.wlCleanerMsg, /注意：有 3 部是 YouTube 新版版面的影片，讀不到，沒有檢查到/);
});

test('新版版面：推薦的播放清單卡片、別份清單的連結、舊版影片自己的連結、隱藏舊頁面裡的都不算', async () => {
  const p = boot();
  p.links.push(link('/watch?v=v9&list=PLREC&pp=x'), ...lockups(0, 3, 'PLREC'), ...lockups(0, 3, 'WL', { inHiddenPage: true }),
    ...lockups(0, 5, 'WL', { lockup: false, inRow: p.rows[0] }), link('/watch?v=v0&list=WL&index=1', { lockup: false }));
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
  // 影片還沒顯示、只有上方「全部播放」的連結：不能說成新版版面
  const q = boot({ n: 0 });
  q.links.push(link('/watch?v=v0&list=WL&index=1', { lockup: false }));
  assert.deepEqual(await del(q), []);
  assert.match(q.status(), /符合 0 部.*畫面上沒有影片/);
});

test('讀不到排序選單、但影片資料還在：「最舊」「保留最新」說明原因，其他條件照常能用', async () => {
  const p = boot();
  p.sorts.length = 0;
  assert.deepEqual(await del(p), []);
  assert.match(p.status(), /^錯誤：讀不到 YouTube 的排序選單.*沒有刪除任何影片.*其他條件/);
  assert.deepEqual(await del(p, { oldest: '', kw: 'title 1' }), ['s1'], p.status());
  // 真的不是清單頁的內容
  const q = boot({ n: 0 });
  q.sorts.length = 0;
  assert.deepEqual(await del(q), []);
  assert.equal(q.status(), '錯誤：這頁不是可編輯的播放清單');
});

test('頁面上有不只一個排序選單元件、第一個是空的：用有內容的那個', async () => {
  const p = boot({ sortIdx: 1, onSort: sorter() });
  refill(p.rows, NEWEST);
  p.sorts.unshift({ data: undefined, closest: () => null }, { data: { subMenuItems: [] }, closest: () => null });
  assert.deepEqual(await del(p), ['s0', 's1'], p.status());
});

test('影片沒有 setVideoId（別人的清單，或新版資料）：不刪，並說是哪一種可能', async () => {
  const p = boot();
  p.rows.forEach((r) => { delete r.data.setVideoId; });
  assert.deepEqual(await del(p, { oldest: '', kw: 'title' }), []);
  assert.match(p.status(), /^錯誤：.*setVideoId.*沒有刪除任何影片.*不是自己的清單.*新版版面/);
});

test('重新整理後顯示上次的結果並清掉暫存；切到別的頁面時面板收起來', () => {
  const session = { wlCleanerMsg: '完成，移除 5 部。' };
  const p = boot({ session });
  session.removeItem = (k) => { delete session[k]; };
  assert.equal(boot({ session }).status(), '完成，移除 5 部。（頁面已重新整理，上方總數為最新）');
  assert.equal(session.wlCleanerMsg, undefined);
  p.navigate('?v=v0', '/watch');
  assert.equal(p.host.removed, true);
});

test('匯出 CSV：開頭有 BOM 與標題列，公式開頭的標題補單引號', async () => {
  const p = boot({ n: 2 });
  p.rows[0].data.title = { simpleText: '=cmd()' };
  let file;
  Object.assign(p.ctx, { Blob, URL: Object.assign(function (...a) { return new URL(...a); }, { createObjectURL: (b) => { file = b; return 'blob:x'; }, revokeObjectURL() {} }) });
  p.set({ kw: 'cmd' });
  await p.$('csv').onclick();
  assert.equal(p.status(), '已匯出 1 部');
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer()).slice(0, 3)], [0xef, 0xbb, 0xbf], '沒有 BOM 的話 Excel 認不得 UTF-8');
  const lines = (await file.text()).split('\n');
  assert.equal(lines[0], 'videoId,標題,頻道,秒數,觀看%,資訊,網址');
  assert.match(lines[1], /^"v0","'=cmd\(\)","ch","60",/);
});
