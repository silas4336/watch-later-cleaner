// 面板與流程的測試：用一個很小的假 DOM 跑整份 content.js，不用安裝套件（node --test）。
// 假 DOM 只模擬 content.js 用到的部分；YouTube 的元件（清單項目、排序、續載、ytd-app.resolveCommand、
// edit_playlist 回應）都是照程式讀的欄位做的替身。真的 YouTube 頁面、Chrome 的焦點框和報讀器朗讀
// 這裡驗證不到，要在瀏覽器裡實際試。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

// ---- 假 DOM
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.parentNode = null;
    this.style = {};
    this.attrs = {};
    this.listeners = {};
    this.validity = { badInput: false };
    this.checked = false;
    if (this.tagName === 'SELECT') {
      let v;
      Object.defineProperty(this, 'value', {
        get: () => v ?? this.childNodes.find((c) => c.tagName === 'OPTION')?.value ?? '',
        set: (x) => { v = x; },
      });
    } else {
      this.value = '';
    }
  }
  append(...kids) {
    for (const k of kids) {
      const n = typeof k === 'string' ? { text: k } : k;
      if (n instanceof El) n.remove();
      n.parentNode = this;
      this.childNodes.push(n);
    }
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
  get textContent() {
    return this.childNodes.map((c) => (c instanceof El ? c.textContent : c.text)).join('');
  }
  set textContent(s) {
    this.childNodes = [{ text: String(s), parentNode: this }];
  }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  getAttribute(n) { return this.attrs[n] ?? null; }
  removeAttribute(n) { delete this.attrs[n]; }
  addEventListener(t, f) { (this.listeners[t] ??= []).push(f); }
  dispatch(t, e) { for (const f of this.listeners[t] ?? []) f(e); }
  focus() { this.doc.activeElement = this; }
  click() {
    if (this.tagName === 'A') this.doc.downloads.push({ href: this.href, download: this.download });
    return this.onclick?.({});
  }
  attachShadow() {
    this.shadowRoot = new El('#shadow-root');
    this.shadowRoot.host = this;
    this.shadowRoot.getElementById = (id) => find(this.shadowRoot, (e) => e.id === id);
    this.shadowRoot.querySelector = (tag) => find(this.shadowRoot, (e) => e.tagName === tag.toUpperCase());
    return this.shadowRoot;
  }
  matches(sel) {
    return sel.split(',').some((part) => {
      const m = part.trim().match(/^(\w+)(?:\[type=(\w+)\])?$/);
      return m && this.tagName === m[1].toUpperCase() && (!m[2] || this.type === m[2]);
    });
  }
}
const all = (root) => root.childNodes.filter((c) => c instanceof El).flatMap((c) => [c, ...all(c)]);
const find = (root, pred) => all(root).find(pred) ?? null;

// ---- 假的 YouTube 播放清單頁
const video = (i, o = {}) => ({
  videoId: `v${i}`,
  setVideoId: o.noSet ? undefined : `s${i}`,
  title: { simpleText: o.title ?? `Video ${i}` },
  shortBylineText: { runs: [{ text: o.channel ?? 'Channel' }] },
  lengthSeconds: String(o.seconds ?? 300),
  videoInfo: { runs: [{ text: o.age ?? '3 年前' }] },
  thumbnailOverlays: o.watched ? [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: o.watched } }] : [],
});
const SORT_TITLES = ['手動', '新增日期（最新）', '新增日期（最舊）', '最熱門', '發布日期（最新）', '發布日期（最舊）'];

function setup({
  videos = Array.from({ length: 5 }, (_, i) => video(i)),
  sort = 2,
  pathname = '/playlist',
  list = 'WL',
  stored = {},
  confirmAnswer = true,
  onContinuation = null,
  continuation = false,
  responses = [],
  saved = {},
  storageBlocked = false,
  scale = 1000,
  sortCount = 6,
  noApp = false,
} = {}) {
  const doc = { activeElement: null, downloads: [], listeners: {} };
  const make = (tag) => Object.assign(new El(tag), { doc });
  doc.createElement = make;
  doc.body = make('body');
  doc.addEventListener = (t, f) => { (doc.listeners[t] ??= []).push(f); };

  const state = { items: [], commands: [], edits: [], confirms: [], reloads: 0, cont: continuation, observers: new Set() };
  const item = (data) => {
    const it = { data, style: {}, isConnected: true, remove() { this.isConnected = false; state.items = state.items.filter((x) => x !== this); } };
    return it;
  };
  state.setVideos = (vs) => { state.items.forEach((x) => { x.isConnected = false; }); state.items = vs.map(item); };
  state.addVideos = (vs) => { state.items.push(...vs.map(item)); };
  state.mutate = () => { for (const o of [...state.observers]) o.cb([]); };
  state.setVideos(videos);

  const sortMenu = { data: { subMenuItems: SORT_TITLES.slice(0, sortCount).map((title, i) => ({ title, selected: i === sort, serviceEndpoint: { sortBy: i } })) } };
  const app = {
    resolveCommand(cmd) {
      state.commands.push(cmd);
      if (cmd.playlistEditEndpoint) {
        state.edits.push(cmd.playlistEditEndpoint);
        // YouTube 的網路層自己處理失敗，這裡同樣吞掉，不讓測試出現未處理的 rejection
        ctx.window.fetch({ url: 'https://www.youtube.com/youtubei/v1/browse/edit_playlist?prettyPrint=false' }).catch(() => {});
      } else if (cmd.sortBy === 2) {
        // 換成最舊在前：整份清單換成新的元件
        state.setVideos([...videos].reverse());
        state.mutate();
      } else if (cmd.continuationEndpoint) {
        onContinuation?.(state);
      }
    },
  };
  const query = (sel) => {
    if (sel === 'ytd-playlist-video-renderer') return state.items;
    if (sel === 'ytd-app') return [noApp ? {} : app];
    if (sel === 'yt-sort-filter-sub-menu-renderer') return sort == null ? [] : [sortMenu];
    if (sel === 'ytd-continuation-item-renderer') return state.cont ? [{ data: { continuationEndpoint: { continuationEndpoint: true } }, isConnected: true }] : [];
    return [];
  };
  doc.querySelectorAll = query;
  doc.querySelector = (sel) => query(sel)[0] ?? null;

  // responses 每項是狀態字串，或 { status, delay（真實毫秒）, reject }
  const baseFetch = async () => {
    const r = responses.length ? responses.shift() : 'STATUS_SUCCEEDED';
    const spec = typeof r === 'string' ? { status: r } : r;
    if (spec.delay) await new Promise((res) => setTimeout(res, spec.delay));
    if (spec.reject) throw new TypeError('Failed to fetch');
    return { status: spec.http ?? 200, clone: () => ({ json: async () => ({ status: spec.status }) }) };
  };
  class MutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() { state.observers.add(this); }
    disconnect() { state.observers.delete(this); }
  }
  const blobs = [];
  const ctx = {
    document: doc,
    location: { search: `?list=${list}`, pathname, reload: () => { state.reloads++; } },
    localStorage: {
      data: { ...saved },
      getItem(k) { if (storageBlocked) throw new Error('blocked'); return this.data[k] ?? null; },
      setItem(k, v) { if (storageBlocked) throw new Error('blocked'); this.data[k] = String(v); },
    },
    sessionStorage: Object.assign(Object.create({ removeItem(k) { delete this[k]; } }), stored),
    MutationObserver,
    // 時間預設縮短 1000 倍：60 秒逾時變 60 毫秒，測試不用真的等
    setTimeout: (f, ms = 0) => setTimeout(f, ms / scale),
    clearTimeout,
    confirm: (msg) => { state.confirms.push(msg); return confirmAnswer; },
    console: { error() {}, warn() {}, log() {} },
    URLSearchParams,
    Blob,
    URL: { createObjectURL: (b) => { blobs.push(b); return 'blob:test'; }, revokeObjectURL() {} },
    fetch: baseFetch,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);

  const host = doc.body.childNodes[0] ?? null;
  const root = host?.shadowRoot;
  const $ = (id) => root.getElementById(id);
  const status = () => $('st').textContent;
  const set = (id, v) => { $(id).value = v; };
  const press = (id) => $(id).click();
  const fire = (t) => { for (const f of doc.listeners[t] ?? []) f(); };
  const navigate = (p, l) => { fire('yt-navigate-start'); ctx.location.pathname = p; ctx.location.search = `?list=${l}`; fire('yt-navigate-finish'); };
  return { doc, ctx, state, host, root, $, status, set, press, navigate, blobs };
}

// ---- 結構與無障礙
test('面板只出現在播放清單頁，切走會收起來', () => {
  const p = setup();
  assert.ok(p.host, '播放清單頁應該有面板');
  p.navigate('/watch', 'WL');
  assert.equal(p.doc.body.childNodes.length, 0);
  p.navigate('/playlist', 'WL');
  assert.equal(p.doc.body.childNodes.length, 1);
  assert.equal(setup({ pathname: '/' }).host, null);
});

test('每個欄位都包在有文字的 label 裡（有可讀名稱），ID 不重複', () => {
  const { root } = setup();
  const controls = all(root).filter((e) => ['INPUT', 'SELECT'].includes(e.tagName));
  assert.ok(controls.length >= 13);
  for (const c of controls) {
    let l = c.parentNode;
    while (l && l.tagName !== 'LABEL') l = l.parentNode;
    assert.ok(l, `${c.id} 沒有 label`);
    const name = l.childNodes.filter((k) => !(k instanceof El)).map((k) => k.text).join('').trim();
    assert.ok(name, `${c.id} 的 label 沒有文字`);
  }
  const ids = all(root).map((e) => e.id).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length, '有重複的 id');
});

test('面板標明中文、狀態列是 polite live region、停止鈕一開始是停用', () => {
  const { root, $ } = setup();
  assert.equal(find(root, (e) => e.tagName === 'DETAILS').lang, 'zh-Hant');
  assert.equal($('st').role, 'status');
  assert.equal($('st').ariaLive, 'polite');
  assert.equal($('stop').getAttribute('aria-disabled'), 'true');
  for (const id of ['prev', 'csv', 'del']) assert.equal($(id).getAttribute('aria-disabled'), 'false');
});

// WCAG 相對亮度與對比
const lum = (hex) => {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

test('顏色對比符合 WCAG 2.2 AA（文字 4.5、框線與焦點框 3）', () => {
  const { root } = setup();
  const css = find(root, (e) => e.tagName === 'STYLE').textContent;
  const pick = (re) => { const m = css.match(re); assert.ok(m, `CSS 找不到 ${re}`); return m[1]; };
  const panel = pick(/\.p \{[^}]*background: (#\w+)/);
  const text = pick(/\.p \{[^}]*[^-]color: (#\w+)/);
  const field = pick(/select \{[^}]*background: (#\w+)/);
  const border = pick(/border: 1px solid (#\w+)/);
  const hint = pick(/small \{ color: (#\w+)/);
  const placeholder = pick(/::placeholder \{ color: (#\w+)/);
  const button = pick(/button \{ background: (#\w+)/);
  const danger = pick(/button\.d \{ background: (#\w+)/);
  const focus = pick(/:focus-visible \{ outline: 2px solid (#\w+)/);
  const invalid = pick(/\[aria-invalid=true\] \{ border-color: (#\w+)/);
  const checks = [
    ['面板文字', text, panel, 4.5],
    ['說明與小標', hint, panel, 4.5],
    ['欄位文字', text, field, 4.5],
    ['欄位提示字（不限、逗號分隔）', placeholder, field, 4.5],
    ['按鈕文字', text, button, 4.5],
    ['刪除鈕文字', text, danger, 4.5],
    ['欄位框線', border, panel, 3],
    ['焦點框', focus, panel, 3],
    ['錯誤欄位框線', invalid, panel, 3],
  ];
  for (const [what, fg, bg, min] of checks) {
    const c = contrast(fg, bg);
    assert.ok(c >= min, `${what} ${fg} / ${bg} = ${c.toFixed(2)}，要 ≥ ${min}`);
  }
});

test('窄視窗不會超出畫面（WCAG 1.4.10）', () => {
  const { root } = setup();
  const css = find(root, (e) => e.tagName === 'STYLE').textContent;
  assert.match(css, /width: min\(320px, calc\(100vw - 32px\)\)/);
});

test('在欄位裡打字的按鍵不往外傳（避免觸發 YouTube 快捷鍵），按鈕上的不攔', () => {
  const { host, $ } = setup();
  const send = (target) => {
    let stopped = false;
    for (const f of host.listeners.keydown) f({ composedPath: () => [target], stopPropagation: () => { stopped = true; } });
    return stopped;
  };
  assert.equal(send($('kw')), true);
  assert.equal(send($('age')), true);
  assert.equal(send($('watch')), true);
  assert.equal(send($('prev')), false);
  assert.equal(send($('dry')), false);
});

// ---- 操作流程
test('沒設條件：提示至少設一個，不載入也不刪', async () => {
  const p = setup();
  await p.press('prev');
  assert.equal(p.status(), '請至少設定一個條件');
  await p.press('del');
  assert.equal(p.state.edits.length, 0);
});

test('只填「排除（保留）含」：不選任何影片，提示要再設一個選中的條件', async () => {
  const p = setup();
  p.set('nokw', 'music');
  await p.press('prev');
  assert.equal(p.status(), '「排除（保留）含」只會把影片留下，請再設至少一個選中的條件');
  assert.ok(p.state.items.every((i) => !i.style.outline));
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.state.edits.length, 0);
  assert.equal(p.state.confirms.length, 0);
  // 搭配其他條件時排除照常生效
  p.set('watch', 'unseen');
  p.set('nokw', 'video 1');
  await p.press('prev');
  assert.match(p.status(), /符合 4 部/);
});

test('面板記住收起狀態；儲存被封鎖時照預設展開', () => {
  const details = (p) => find(p.root, (e) => e.tagName === 'DETAILS');
  const p = setup();
  assert.equal(details(p).open, true, '第一次是展開的');
  details(p).open = false;
  details(p).dispatch('toggle', { target: details(p) });
  assert.equal(p.ctx.localStorage.data['wlCleaner.panelOpen'], '0');
  assert.equal(details(setup({ saved: { 'wlCleaner.panelOpen': '0' } })).open, false, '下次打開仍是收起的');
  assert.equal(details(setup({ saved: { 'wlCleaner.panelOpen': '1' } })).open, true);
  const blocked = setup({ storageBlocked: true });
  assert.equal(details(blocked).open, true);
  assert.doesNotThrow(() => details(blocked).dispatch('toggle', { target: details(blocked) }));
});

test('沒在執行時按停止，不會一直顯示「停止中…」', () => {
  const p = setup();
  p.press('stop');
  assert.equal(p.status(), '');
});

test('欄位填錯：狀態列指出欄位，那一格標成有誤並取得焦點；改對後標記拿掉', async () => {
  const p = setup();
  p.set('keep', '-5');
  await p.press('prev');
  assert.match(p.status(), /錯誤：「保留最新 N 部」要填 0 以上的整數/);
  assert.equal(p.$('keep').getAttribute('aria-invalid'), 'true');
  assert.equal(p.$('keep').getAttribute('aria-describedby'), 'st');
  assert.equal(p.doc.activeElement, p.$('keep'));
  p.set('keep', '2');
  await p.press('prev');
  assert.equal(p.$('keep').getAttribute('aria-invalid'), null);
  assert.doesNotMatch(p.status(), /錯誤/);
});

test('每批筆數填錯在載入前就擋下並標出那一格', async () => {
  const p = setup();
  p.set('oldest', '2');
  p.set('size', '0.5');
  await p.press('del');
  assert.match(p.status(), /「每批刪幾部」/);
  assert.equal(p.$('size').getAttribute('aria-invalid'), 'true');
  assert.equal(p.state.commands.length, 0, '不該先去載入清單');
});

test('預覽：切成最舊在前，最舊 2 部加紅框；執行完按鈕恢復', async () => {
  const p = setup({ sort: 1 });
  p.set('oldest', '2');
  await p.press('prev');
  assert.ok(p.state.commands.some((c) => c.sortBy === 2), '要先切排序');
  const marked = p.state.items.filter((i) => i.style.outline).map((i) => i.data.videoId);
  assert.deepEqual(marked, ['v4', 'v3']);
  assert.match(p.status(), /符合 2 部/);
  assert.match(p.status(), /清單排序已切成「新增日期（最舊）」，這個設定會留在 YouTube 上/);
  assert.equal(p.$('prev').getAttribute('aria-disabled'), 'false');
  assert.equal(p.$('stop').getAttribute('aria-disabled'), 'true');
});

test('預覽時清單會續載到底', async () => {
  const p = setup({
    continuation: true,
    onContinuation: (s) => { s.cont = false; s.addVideos([video(10), video(11)]); s.mutate(); },
  });
  p.set('watch', 'unseen');
  await p.press('prev');
  assert.match(p.status(), /已載入 7 部，符合 7 部/);
  assert.doesNotMatch(p.status(), /排序已切成/, '本來就是最舊在前，不必提');
  assert.doesNotMatch(p.status(), /注意/);
});

test('YouTube 沒給下一頁（逾時）：結果註明沒有全部載入，確認框也提醒', async () => {
  const p = setup({ continuation: true });
  p.set('watch', 'unseen');
  await p.press('prev');
  assert.match(p.status(), /符合 5 部/);
  assert.match(p.status(), /注意：YouTube 太久沒給下一頁，清單沒有全部載入/);
  p.$('dry').checked = false;
  await p.press('del');
  assert.match(p.state.confirms[0], /清單沒有全部載入/);
});

test('載入途中按停止：刪除不會繼續，狀態列說沒有刪', async () => {
  let p;
  p = setup({
    continuation: true,
    onContinuation: (s) => { p.press('stop'); s.addVideos([video(10)]); s.mutate(); },
  });
  p.set('watch', 'unseen');
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.status(), '已停止，沒有刪除任何影片。');
  assert.equal(p.state.edits.length, 0);
  assert.equal(p.state.confirms.length, 0);
});

test('模擬刪除：不送出刪除，並說明要取消勾選才會真的刪', async () => {
  const p = setup();
  p.set('oldest', '3');
  await p.press('del');
  assert.equal(p.state.edits.length, 0);
  assert.equal(p.state.reloads, 0);
  assert.match(p.status(), /完成，模擬 3 部。沒有實際刪除；要真的刪除，請取消勾選「模擬（不實際刪除）」再按一次。/);
});

test('確認框按取消：不刪，狀態列說已取消', async () => {
  const p = setup({ confirmAnswer: false });
  p.set('oldest', '3');
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.state.edits.length, 0);
  assert.equal(p.status(), '已取消，沒有刪除任何影片。');
  assert.match(p.state.confirms[0], /確定要從清單永久移除 3 部影片/);
});

test('實際刪除：依每批筆數分批送出，刪完存結果訊息並重新整理', async () => {
  const p = setup();
  p.set('watch', 'unseen');
  p.set('size', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await p.press('del');
  assert.deepEqual(p.state.edits.map((e) => e.actions.length), [2, 2, 1]);
  assert.deepEqual(JSON.parse(JSON.stringify(p.state.edits[0].actions[0])), { setVideoId: 's0', action: 'ACTION_REMOVE_VIDEO' });
  assert.equal(p.state.edits[0].playlistId, 'WL');
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 5 部。');
  assert.equal(p.state.reloads, 1);
});

test('一批失敗：等一下重試同一批，成功後繼續', async () => {
  const p = setup({ responses: ['STATUS_FAILED'] });
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.state.edits.length, 2);
  assert.deepEqual(p.state.edits[0].actions, p.state.edits[1].actions);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
});

test('網路錯誤：不用等逾時，馬上重試同一批', async () => {
  const p = setup({ responses: [{ reject: true }] });
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  const t0 = Date.now();
  await p.press('del');
  assert.equal(p.state.edits.length, 2);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
  assert.ok(Date.now() - t0 < 50, '不該等到 60 秒（測試裡縮成 60 毫秒）逾時');
});

test('刪過之後同一份清單要重新整理才能再選；切到別的清單不受影響', async () => {
  const p = setup();
  p.set('oldest', '1');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await p.press('del');
  await p.press('prev');
  assert.match(p.status(), /清單剛被修改過，請先重新整理頁面再操作/);
  p.navigate('/playlist', 'PLother');
  await p.press('prev');
  assert.doesNotMatch(p.status(), /錯誤/);
  // 在別的清單模擬刪除：不該因為前一份清單刪過就重新整理
  p.$('dry').checked = true;
  await p.press('del');
  assert.match(p.status(), /完成，模擬 1 部/);
  assert.equal(p.state.reloads, 1);
});

test('舊版面沒有 setVideoId：直接報錯，不刪', async () => {
  const p = setup({ videos: [video(0), video(1, { noSet: true })] });
  p.set('oldest', '2');
  p.$('dry').checked = false;
  await p.press('del');
  assert.match(p.status(), /沒有 setVideoId/);
  assert.equal(p.state.edits.length, 0);
});

test('不是可編輯的清單（沒有排序選項）：報錯', async () => {
  const p = setup({ sort: null });
  p.set('oldest', '1');
  await p.press('prev');
  assert.match(p.status(), /這頁不是可編輯的播放清單/);
});

test('重新整理後顯示上次的結果並清掉暫存', () => {
  const p = setup({ stored: { wlCleanerMsg: '完成，移除 5 部。' } });
  assert.equal(p.status(), '完成，移除 5 部。（頁面已重新整理，上方總數為最新）');
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, undefined);
});

test('匯出 CSV：有標題列，公式開頭的標題補單引號', async () => {
  const p = setup({ videos: [video(0, { title: '=cmd()' }), video(1)] });
  p.set('kw', 'cmd');
  await p.press('csv');
  assert.equal(p.status(), '已匯出 1 部');
  assert.equal(p.doc.downloads.length, 1);
  const text = await p.blobs[0].text();
  const bytes = new Uint8Array(await p.blobs[0].arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], '開頭要有 BOM，Excel 才認得 UTF-8');
  assert.match(text, /^videoId,標題,頻道,秒數,觀看%,資訊,網址\n/);
  assert.match(text, /"v0","'=cmd\(\)"/);
});

// ---- 第三輪：中途取消、離開頁面、錯誤恢復、YouTube 改版、重複點擊
const ms = (n) => new Promise((r) => setTimeout(r, n));

test('退避等待中按停止：馬上停，不用等到睡完', async () => {
  // 用真實時間：第一批失敗後要等 5 秒才重試
  const p = setup({ scale: 1, responses: ['STATUS_FAILED'] });
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  const t0 = Date.now();
  const running = p.press('del');
  await ms(50);
  assert.match(p.status(), /5 秒後重試/);
  p.press('stop');
  await running;
  assert.ok(Date.now() - t0 < 1000, `停止花了 ${Date.now() - t0} 毫秒`);
  assert.equal(p.state.edits.length, 1, '停止後不該再送');
  assert.equal(p.status(), '已停止，移除 0 部。');
  assert.equal(p.state.reloads, 0);
});

test('續載等待中按停止：馬上停，結果註明是停止不是逾時', async () => {
  const p = setup({ scale: 1, continuation: true });
  p.set('watch', 'unseen');
  const t0 = Date.now();
  const running = p.press('prev');
  await ms(30);
  p.press('stop');
  await running;
  assert.ok(Date.now() - t0 < 1000);
  assert.match(p.status(), /注意：已停止載入/);
});

test('YouTube 拒絕刪除（HTTP 403）：不重試，直接停並說明怎麼接著做', async () => {
  const p = setup({ responses: [{ status: undefined, http: 403 }] });
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.state.edits.length, 1);
  assert.match(p.status(), /錯誤：YouTube 拒絕了刪除請求（HTTP 403），已停止。已移除 0 部。請重新整理頁面看目前的總數/);
});

test('被限速（HTTP 429）照舊退避重試', async () => {
  const p = setup({ responses: [{ status: undefined, http: 429 }] });
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await p.press('del');
  assert.equal(p.state.edits.length, 2);
  assert.equal(p.ctx.sessionStorage.wlCleanerMsg, '完成，移除 2 部。');
});

test('刪除途中切到別的頁面：停下來、不重新整理別的頁面、清單 ID 不變', async () => {
  const p = setup({ responses: [{ status: 'STATUS_SUCCEEDED', delay: 40 }] });
  p.set('oldest', '4');
  p.set('size', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  const running = p.press('del');
  await ms(10);
  p.navigate('/watch', 'PLother');
  await running;
  assert.equal(p.state.edits.length, 1, '送出中的那一批送完就停');
  assert.equal(p.state.edits[0].playlistId, 'WL');
  assert.equal(p.state.reloads, 0, '不能重新整理使用者正在看的頁面');
  assert.match(p.status(), /已停止，移除 2 部。離開了原本的清單，所以沒有重新整理/);
  // 回到原本的清單（沒重新整理）：要先重新整理才能再選
  p.navigate('/playlist', 'WL');
  await p.press('prev');
  assert.match(p.status(), /清單剛被修改過/);
});

test('排序選項數量變了（YouTube 改版）：不篩選、不刪', async () => {
  const p = setup({ sortCount: 5 });
  p.set('oldest', '1');
  p.$('dry').checked = false;
  await p.press('del');
  assert.match(p.status(), /排序選項跟預期不同，YouTube 可能改版了/);
  assert.equal(p.state.commands.length, 0);
});

test('找不到 YouTube 的指令介面：清楚的錯誤訊息，不是程式錯誤', async () => {
  const p = setup({ noApp: true });
  p.set('oldest', '1');
  await p.press('prev');
  assert.equal(p.status(), '錯誤：找不到 YouTube 的指令介面，YouTube 可能改版了，這個工具暫時不能用');
});

test('頁面上沒有影片資料：說明是空清單或改版，不顯示「符合 0 部」', async () => {
  const p = setup({ videos: [] });
  p.set('oldest', '1');
  await p.press('prev');
  assert.equal(p.status(), '這頁找不到影片資料：清單是空的，或 YouTube 改版了');
});

test('連按兩次刪除：只跑一次', async () => {
  const p = setup();
  p.set('oldest', '2');
  p.set('gap', '0');
  p.$('dry').checked = false;
  await Promise.all([p.press('del'), p.press('del'), p.press('prev'), p.press('csv')]);
  assert.equal(p.state.confirms.length, 1);
  assert.equal(p.state.edits.length, 1);
  assert.equal(p.doc.downloads.length, 0);
  assert.equal(p.state.reloads, 1);
});
