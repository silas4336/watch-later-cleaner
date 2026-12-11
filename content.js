// 在頁面的 MAIN world 執行：要讀 YouTube 元件的 .data，並透過 ytd-app.resolveCommand
// 送出 YouTube 自己的指令（驗證交給 YouTube 的網路層，不必碰 cookie）。
// 不點選單：點選單的作法在背景分頁會失效（YouTube 不渲染彈出選單），而且一次只能刪一部。
(() => {
  if (window.__wlCleaner) return;
  window.__wlCleaner = 1;

  const ITEM = 'ytd-playlist-video-renderer';
  // 按「停止」或離開清單時要叫醒正在等的 sleep／waitFor：退避重試一等可能好幾分鐘，以前按了停止要等到睡完才停
  const wakers = new Set();
  const wakeAll = () => { for (const w of [...wakers]) w(); };
  const sleep = (ms) => new Promise((r) => {
    const done = () => { clearTimeout(t); wakers.delete(done); r(); };
    const t = setTimeout(done, ms);
    wakers.add(done);
  });
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const items = () => $$(ITEM).filter((e) => e.data?.videoId);
  // 只要第一部：querySelector 找到第一個就停，不必掃過幾千部（等排序換好時每次 DOM 變動都會呼叫）
  const firstItem = () => { const e = document.querySelector(ITEM); return e?.data?.videoId ? e : items()[0]; };
  const app = () => document.querySelector('ytd-app');
  const listId = () => new URLSearchParams(location.search).get('list');
  // dirty：刪過之後「載入下一頁」仍用刪除前的位置，會跳過影片，必須重新整理才能再選。
  // 記的是被改過的清單 ID：在 YouTube 裡切到別的清單時那份是新載入的，不必擋
  let stop = false, busy = false, knownSort = null, dirty = null;

  // 只靠 MutationObserver 等待：背景分頁的 setTimeout 會被 Chrome 節流到最慢一分鐘一次
  const waitFor = (cond, ms = 30000) => new Promise((resolve) => {
    if (cond()) return resolve(true);
    const finish = (v) => { mo.disconnect(); clearTimeout(t); wakers.delete(wake); resolve(v); };
    const wake = () => finish(cond());
    const mo = new MutationObserver(() => { if (cond()) finish(true); });
    mo.observe(document.querySelector('ytd-app') || document.body, { childList: true, subtree: true });
    const t = setTimeout(wake, ms);
    wakers.add(wake);
  });

  // ---- edit_playlist 回應：resolveCommand 不回傳結果，只好從 fetch 讀回應確認 STATUS_SUCCEEDED
  const waiters = [];
  // 回應依送出順序交給等待中的批次。限制：某批逾時後回應才晚到，可能被下一批拿去，
  // 那時「已移除幾部」可能算錯，但送出去的永遠只有選中的影片，刪完重新整理的總數才是準的
  const deliver = (res) => waiters.shift()?.(res);
  const origFetch = window.fetch;
  window.fetch = async function (...a) {
    const isEdit = String(a[0]?.url ?? a[0]).includes('/youtubei/v1/browse/edit_playlist');
    let r;
    try {
      r = await origFetch.apply(this, a);
    } catch (err) {
      // 網路錯誤：立刻當成這批失敗去重試，不必乾等 60 秒逾時
      if (isEdit && waiters.length) deliver({ error: String(err?.message ?? err) });
      throw err;
    }
    if (isEdit && waiters.length) {
      r.clone().json().then((j) => deliver({ http: r.status, status: j.status }), () => deliver({ http: r.status }));
    }
    return r;
  };
  const edit = (playlistEditEndpoint) => new Promise((resolve) => {
    const w = (res) => { clearTimeout(t); resolve(res); };
    // 逾時要把自己從佇列拿掉，否則下一批的回應會被這個過期的 waiter 吃掉，之後每批都錯位逾時
    const t = setTimeout(() => {
      const k = waiters.indexOf(w);
      if (k >= 0) waiters.splice(k, 1);
      resolve({ timeout: true });
    }, 60000);
    waiters.push(w);
    app().resolveCommand({
      commandMetadata: { webCommandMetadata: { sendPost: true, apiUrl: '/youtubei/v1/browse/edit_playlist' } },
      playlistEditEndpoint,
    });
  });

  // ---- 排序：隱藏的 sort 元件順序固定 0手動 1新增(新) 2新增(舊) 3熱門 4發布(新) 5發布(舊)
  const SORT = ['手動', '新增日期（最新）', '新增日期（最舊）', '最熱門', '發布日期（最新）', '發布日期（最舊）'];
  const sortItems = () => document.querySelector('yt-sort-filter-sub-menu-renderer')?.data?.subMenuItems ?? [];
  const text = (e) => e?.textContent.replace(/\s+/g, ' ').trim() || '';
  // 使用者從下拉選單換排序後隱藏資料不會更新，所以看畫面上的標籤；我們自己用指令換的則以 knownSort 為準（標籤不會更新）
  const sortIdx = () => {
    if (knownSort !== null) return knownSort;
    const titles = sortItems().map((s) => s.title);
    const chip = $$('chip-bar-view-model chip-view-model').map(text).find((c) => titles.includes(c));
    return chip ? titles.indexOf(chip) : sortItems().findIndex((s) => s.selected);
  };
  // 回傳有沒有真的換排序：這個設定會留在 YouTube 上，換了要在結果裡告訴使用者
  async function sortOldestFirst(say) {
    if (sortIdx() === 2) return false;
    const ep = sortItems()[2]?.serviceEndpoint;
    if (!ep) throw new Error('找不到排序選項（這個清單不支援排序）');
    say('切換排序為「新增日期（最舊）」…');
    const first = firstItem();
    app().resolveCommand(ep);
    // 清單會整個換掉：等原本第一部的元件消失或換了內容
    await waitFor(() => !first?.isConnected || firstItem() !== first || firstItem()?.data?.videoId !== first.data.videoId, 30000);
    knownSort = 2;
    return true;
  }

  // 回傳 'done'（載完或夠了）、'stopped'（按了停止）、'timeout'（YouTube 30 秒沒給下一頁）。
  // 以前三種都一樣直接結束，沒載完也照樣顯示「符合 N 部」，看不出只篩了一部分
  async function load(say, need = Infinity) {
    while (items().length < need) {
      if (stop) return 'stopped';
      const c = document.querySelector('ytd-continuation-item-renderer');
      if (!c?.data?.continuationEndpoint) return 'done';
      const n = items().length;
      say(`載入中… 已載入 ${n} 部`);
      app().resolveCommand(c.data.continuationEndpoint);
      if (!(await waitFor(() => items().length > n, 30000))) return stop ? 'stopped' : 'timeout';
    }
    return 'done';
  }

  // ---- 每部影片的欄位（都從 .data 讀，與介面語言無關，只有發布時間是文字）
  // 發布時間單位：繁中、簡中、英文、日文介面；認不得的文字 ageDays 是 null，「發布超過 N 天」就不會選中
  const UNIT = {
    秒: 1 / 86400, second: 1 / 86400,
    分鐘: 1 / 1440, 分钟: 1 / 1440, 分: 1 / 1440, minute: 1 / 1440,
    小時: 1 / 24, 小时: 1 / 24, 時間: 1 / 24, hour: 1 / 24,
    天: 1, 日: 1, day: 1,
    週間: 7, 週: 7, 周: 7, week: 7,
    個月: 30, 个月: 30, か月: 30, ヶ月: 30, month: 30,
    年: 365, year: 365,
  };
  // 長的單位排前面，「週間」才不會只吃到「週」
  const AGE_RE = new RegExp(`(\\d+)\\s*(${Object.keys(UNIT).sort((a, b) => b.length - a.length).join('|')})s?\\s*(前|ago)`, 'i');
  const runs = (t) => t?.simpleText ?? t?.runs?.map((r) => r.text).join('') ?? '';
  const info = (d) => ({
    title: runs(d.title),
    channel: runs(d.shortBylineText),
    seconds: +d.lengthSeconds || null,
    // 「已觀看」標記一定附帶百分比，所以只看百分比
    watched: d.thumbnailOverlays?.find((o) => o.thumbnailOverlayResumePlaybackRenderer)?.thumbnailOverlayResumePlaybackRenderer.percentDurationWatched ?? 0,
    ageDays: (() => {
      const m = runs(d.videoInfo).match(AGE_RE);
      return m ? m[1] * UNIT[m[2].toLowerCase()] : null;
    })(),
    playable: d.isPlayable !== false,
  });

  const WATCH = { any: (w) => true, seen: (w) => w > 0, done: (w) => w >= 90, unseen: (w) => w === 0 };
  // i 是在「最舊在前」排序下的位置，n 是總數；全部條件 AND
  const matches = (v, i, n, f) => {
    if (f.oldest && i >= f.oldest) return false;
    if (f.keep && n - 1 - i < f.keep) return false;
    if (!WATCH[f.watch](v.watched)) return false;
    const hay = (v.title + ' ' + v.channel).toLowerCase();
    if (f.kw.length && !f.kw.some((k) => hay.includes(k))) return false;
    if (f.nokw.length && f.nokw.some((k) => hay.includes(k))) return false;
    if (f.age && !(v.ageDays > f.age)) return false;
    // 直播、首播等沒有長度（null），不能當成 0 秒而被「長度小於」選中
    if (f.shorter && !(v.seconds != null && v.seconds < f.shorter * 60)) return false;
    if (f.longer && !(v.seconds > f.longer * 60)) return false;
    if (f.unplayable && v.playable) return false;
    return true;
  };

  // 面板數字欄位的檢查：留白是不限；負數、小數筆數、打錯的字一律擋下並指出欄位。
  // 以前這些會被當成「不限」或反過來全選（「保留最新 -5 部」會選中整份清單），每批 0.5 部還會讓迴圈卡死
  // 錯誤帶著欄位 ID（field），面板才能把那一格標成有誤並把焦點移過去
  const fieldError = (field, message) => Object.assign(new Error(message), { field });
  const number = (raw, label, integer = false, field) => {
    const s = String(raw ?? '').trim();
    if (s === '') return 0;
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
      throw fieldError(field, `「${label}」要填 0 以上的${integer ? '整數' : '數字'}，或留白`);
    }
    return n;
  };
  const keywords = (raw) => String(raw ?? '').split(/[,，]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const parseFilters = (v) => {
    const watch = String(v.watch ?? 'any');
    if (!Object.hasOwn(WATCH, watch)) throw fieldError('watch', '「觀看狀態」的選項不正確');
    return {
      oldest: number(v.oldest, '刪除最舊 N 部', true, 'oldest'),
      keep: number(v.keep, '保留最新 N 部', true, 'keep'),
      watch,
      age: number(v.age, '發布超過 N 天', false, 'age'),
      shorter: number(v.shorter, '長度小於 N 分鐘', false, 'shorter'),
      longer: number(v.longer, '長度大於 N 分鐘', false, 'longer'),
      kw: keywords(v.kw),
      nokw: keywords(v.nokw),
      unplayable: v.unplayable === true,
    };
  };
  // 每批填 0 或留白用預設 100 部，上限 200；間隔留白是 3 秒
  const runSettings = (v) => ({
    size: Math.min(number(v.size, '每批刪幾部', true, 'size') || 100, 200),
    gapMs: (String(v.gap ?? '').trim() === '' ? 3 : number(v.gap, '每批間隔（秒）', false, 'gap')) * 1000,
  });
  // 匯出 CSV：標題、頻道是上傳者取的，開頭是 = + - @ 的儲存格會被試算表當公式執行，前面補 ' 當成文字
  const csvCell = (s) => `"${String(s ?? '').replace(/^[=+@\t\r-]/, "'$&").replace(/"/g, '""')}"`;

  // ---- 面板（YouTube 啟用 Trusted Types，不能用 innerHTML）
  const h = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids);
    return e;
  };
  const row = (label, input) => h('label', {}, label, input);
  const num = (label, id, placeholder = '不限') => row(label, h('input', { id, type: 'number', min: 0, placeholder }));
  const txt = (label, id) => row(label, h('input', { id, type: 'text', placeholder: '逗號分隔' }));
  const check = (label, id, checked) => row(label, h('input', { id, type: 'checkbox', checked }));
  const dropdown = (label, id, opts) => row(label, h('select', { id }, ...opts.map(([value, t]) => h('option', { value, textContent: t }))));

  // 面板收合狀態記在 YouTube 網域的 localStorage（瀏覽器封鎖儲存時就照預設展開）
  const OPEN_KEY = 'wlCleaner.panelOpen';
  const panelOpen = () => { try { return localStorage.getItem(OPEN_KEY) !== '0'; } catch { return true; } };
  const host = h('div');
  const root = host.attachShadow({ mode: 'open' });
  root.append(
    h('style', { textContent: `
      :host { all: initial }
      .p { position: fixed; right: 16px; bottom: 16px; z-index: 99999; width: min(320px, calc(100vw - 32px)); box-sizing: border-box;
           max-height: 85vh; overflow: auto; color-scheme: dark;
           background: #212121; color: #eee; font: 13px/1.5 sans-serif; border-radius: 12px; padding: 10px 14px; box-shadow: 0 4px 24px #0008 }
      summary { cursor: pointer; font-weight: 600 } h4 { margin: 8px 0 2px; font-size: 12px; color: #aaa; font-weight: 600 }
      label { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin: 4px 0 }
      input[type=text], input[type=number], select { width: 130px; background: #121212; color: #eee; border: 1px solid #8a8a8a; border-radius: 6px; padding: 3px 6px }
      select { width: auto; min-width: 130px; max-width: 60% } ::placeholder { color: #9e9e9e }
      [aria-invalid=true] { border-color: #ff8a80; outline: 1px solid #ff8a80 }
      button { background: #3a3a3a; color: #eee; border: 0; border-radius: 6px; padding: 5px 10px; cursor: pointer; margin: 6px 4px 0 0 }
      button.d { background: #c0392b } button[aria-disabled=true] { opacity: .5; cursor: not-allowed }
      :focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px }
      small { color: #aaa } #st { margin-top: 6px; white-space: pre-wrap }` }),
    h('details', { className: 'p', open: panelOpen(), lang: 'zh-Hant' },
      h('summary', { textContent: '稍後觀看清理' }),
      h('h4', { textContent: '依加入順序' }),
      num('刪除最舊 N 部', 'oldest'),
      num('保留最新 N 部', 'keep'),
      h('h4', { textContent: '依內容' }),
      dropdown('觀看狀態', 'watch', [['any', '不限'], ['seen', '有看過（任何進度）'], ['done', '看完（≥ 90%）'], ['unseen', '沒看過']]),
      num('發布超過 N 天', 'age'),
      num('長度小於 N 分鐘', 'shorter'),
      num('長度大於 N 分鐘', 'longer'),
      txt('標題／頻道含', 'kw'),
      txt('排除（保留）含', 'nokw'),
      check('只選無法播放的影片', 'unplayable', false),
      h('small', { textContent: '條件同時成立才會被選中；沒設任何條件、或只填「排除（保留）含」，都不會選影片。' }),
      h('h4', { textContent: '執行' }),
      num('每批刪幾部', 'size', '100'),
      num('每批間隔（秒）', 'gap', '3'),
      check('模擬（不實際刪除）', 'dry', true),
      check('刪除前跳出確認', 'ask', true),
      h('button', { id: 'prev', textContent: '預覽' }),
      h('button', { id: 'csv', textContent: '匯出 CSV' }),
      h('button', { id: 'del', className: 'd', textContent: '刪除符合的' }),
      h('button', { id: 'stop', textContent: '停止' }),
      h('div', { id: 'st', role: 'status', ariaLive: 'polite' })));
  const $ = (id) => root.getElementById(id);
  root.querySelector('details').addEventListener('toggle', (e) => {
    try { localStorage.setItem(OPEN_KEY, e.target.open ? '1' : '0'); } catch (err) { console.warn('[WL cleaner] 無法記住面板收合狀態', err); }
  });
  const say = (s) => ($('st').textContent = s);
  const FIELDS = ['oldest', 'keep', 'watch', 'age', 'shorter', 'longer', 'kw', 'nokw', 'size', 'gap'];
  const ACTIONS = ['prev', 'csv', 'del'];
  // 執行中用 aria-disabled 而不是 disabled：disabled 會把焦點從剛按的按鈕踢走，鍵盤使用者得從頁首重新找回面板
  const setBusy = (b) => {
    busy = b;
    ACTIONS.forEach((id) => $(id).setAttribute('aria-disabled', String(b)));
    $('stop').setAttribute('aria-disabled', String(!b));
  };
  // 有錯的欄位標成 aria-invalid、說明連到狀態列，並把焦點移過去（WCAG 3.3.1）
  const markInvalid = (id) => {
    FIELDS.forEach((f) => { $(f).removeAttribute('aria-invalid'); $(f).removeAttribute('aria-describedby'); });
    if (!id || !$(id)) return;
    $(id).setAttribute('aria-invalid', 'true');
    $(id).setAttribute('aria-describedby', 'st');
    $(id).focus();
  };
  setBusy(false);
  // 面板在 shadow DOM 裡，鍵盤事件冒泡到 document 時目標會變成面板外框，YouTube 的全頁快捷鍵（例如 / 跳到搜尋框）
  // 可能分不出是在欄位裡打字；從欄位出來的按鍵就不往上傳
  for (const type of ['keydown', 'keypress', 'keyup']) {
    host.addEventListener(type, (e) => {
      if (e.composedPath?.()[0]?.matches?.('input[type=text], input[type=number], select')) e.stopPropagation();
    });
  }
  // 數字欄位打了不是數字的字（例如 1e）時 value 是空字串，要看 badInput 才分得出來，不能當成留白
  const val = (id) => ($(id).validity?.badInput ? 'NaN' : $(id).value);

  const filters = () => parseFilters({
    oldest: val('oldest'),
    keep: val('keep'),
    watch: val('watch'),
    age: val('age'),
    shorter: val('shorter'),
    longer: val('longer'),
    kw: val('kw'),
    nokw: val('nokw'),
    unplayable: $('unplayable').checked,
  });

  async function select(f) {
    // 「排除（保留）含」只會把影片留下；只填它的話等於選中整份清單，第一次用的人很容易誤刪，所以要再搭一個選中的條件
    const selecting = f.oldest || f.keep || f.watch !== 'any' || f.age || f.shorter || f.longer || f.kw.length || f.unplayable;
    if (!selecting) {
      say(f.nokw.length ? '「排除（保留）含」只會把影片留下，請再設至少一個選中的條件' : '請至少設定一個條件');
      return [];
    }
    if (dirty && dirty === listId()) throw new Error('清單剛被修改過，請先重新整理頁面再操作');
    if (!sortItems().length) throw new Error('這頁不是可編輯的播放清單');
    if (typeof app()?.resolveCommand !== 'function') throw new Error('找不到 YouTube 的指令介面，YouTube 可能改版了，這個工具暫時不能用');
    // 「最舊在前」是靠排序選單的第 3 個選項；選項數量變了就可能換成別的排序，選錯順序會刪錯影片，寧可先停用
    if (sortItems().length !== SORT.length) throw new Error('排序選項跟預期不同，YouTube 可能改版了；為了不刪錯影片，這個工具暫時不能用');
    const resorted = await sortOldestFirst(say);
    if (stop) { say('已停止，沒有篩選。'); return []; }
    // 只限「刪除最舊 N 部」時，最上面 N 部就夠了，不必載入整份清單
    const onlyOldest = f.oldest && !f.keep;
    const loaded = await load(say, onlyOldest ? f.oldest : Infinity);
    const all = items();
    if (!all.length) {
      say(loaded === 'stopped' ? '已停止，沒有篩選。' : '這頁找不到影片資料：清單是空的，或 YouTube 改版了');
      return [];
    }
    if (all.some((e) => !e.data.setVideoId)) throw new Error('這個帳號的清單版面沒有 setVideoId，無法批次移除');
    const hit = all.filter((e, i) => matches(info(e.data), i, all.length, f));
    all.forEach((e) => { e.style.outline = ''; });
    hit.forEach((e) => { e.style.outline = '3px solid #e74c3c'; });
    const watchedN = hit.filter((e) => info(e.data).watched > 0).length;
    const partial = loaded === 'stopped' ? '已停止載入，只篩選了已載入的部分。'
      : loaded === 'timeout' ? 'YouTube 太久沒給下一頁，清單沒有全部載入，只篩選了已載入的部分。' : '';
    say(`已載入 ${all.length} 部${onlyOldest ? '（只載入需要的部分）' : ''}，符合 ${hit.length} 部（紅框），其中有看過 ${watchedN} 部`
      + (partial ? `\n注意：${partial}` : '')
      + (resorted ? '\n清單排序已切成「新增日期（最舊）」，這個設定會留在 YouTube 上，之後可以自己改回來。' : ''));
    return Object.assign(hit, { partial });
  }

  const run = (fn) => async () => {
    if (busy) return;
    setBusy(true); stop = false;
    markInvalid(null);
    try {
      await fn();
    } catch (e) {
      say('錯誤：' + e.message);
      console.error('[WL cleaner]', e);
      markInvalid(e.field);
    }
    setBusy(false);
  };

  $('prev').onclick = run(() => select(filters()));
  // 沒在執行時按停止，以前會一直顯示「停止中…」
  $('stop').onclick = () => {
    if (!busy) return;
    stop = true;
    wakeAll();
    say('停止中…（這一批送完就停）');
  };
  // 執行中在 YouTube 裡點到別的頁面：停下來。以前會繼續刪，刪完還會重新整理使用者正在看的頁面，
  // 而且之後的批次會用新頁面的清單 ID 送出
  document.addEventListener('yt-navigate-start', () => {
    if (!busy || stop) return;
    stop = true;
    wakeAll();
    say('離開了原本的清單，已停止（送出中的那一批會送完）。');
  });

  $('csv').onclick = run(async () => {
    const hit = await select(filters());
    if (!hit.length) return;
    const rows = hit.map((e) => {
      const v = info(e.data);
      return [e.data.videoId, v.title, v.channel, v.seconds, v.watched, runs(e.data.videoInfo), `https://www.youtube.com/watch?v=${e.data.videoId}`].map(csvCell).join(',');
    });
    const blob = new Blob(['﻿videoId,標題,頻道,秒數,觀看%,資訊,網址\n' + rows.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    h('a', { href: url, download: `watch-later-${Date.now()}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say(`已匯出 ${hit.length} 部`);
  });

  const AGAIN = '請重新整理頁面看目前的總數，再按一次可以接著刪。';
  $('del').onclick = run(async () => {
    // 先檢查每批筆數與間隔，免得載入整份清單後才發現填錯
    const { size, gapMs } = runSettings({ size: val('size'), gap: val('gap') });
    // 清單 ID 在開始時記下：途中切到別頁，location 會變，不能再從網址讀
    const playlistId = listId();
    const hit = await select(filters());
    if (stop) return say('已停止，沒有刪除任何影片。');
    if (!hit.length) return;
    const dry = $('dry').checked;
    if (!dry && $('ask').checked && !confirm(`確定要從清單永久移除 ${hit.length} 部影片？此動作無法復原。`
      + (hit.partial ? `\n\n注意：${hit.partial}` : ''))) {
      return say('已取消，沒有刪除任何影片。');
    }
    let done = 0, delay = gapMs;
    for (let i = 0; i < hit.length && !stop; ) {
      const chunk = hit.slice(i, i + size);
      if (dry) {
        done += chunk.length;
        i += chunk.length;
        say(`模擬 ${done} / ${hit.length}`);
        continue;
      }
      const res = await edit({
        playlistId,
        actions: chunk.map((e) => ({ setVideoId: e.data.setVideoId, action: 'ACTION_REMOVE_VIDEO' })),
      });
      if (res.status === 'STATUS_SUCCEEDED') {
        dirty = playlistId;
        chunk.forEach((e) => e.remove());
        done += chunk.length;
        i += chunk.length;
        delay = gapMs;
        say(`已移除 ${done} / ${hit.length}`);
      } else if (res.http >= 400 && res.http < 500 && res.http !== 408 && res.http !== 429) {
        // 被拒絕（例如登入過期、請求格式不對）重試也不會成功，不必退避等五分鐘
        throw new Error(`YouTube 拒絕了刪除請求（HTTP ${res.http}），已停止。已移除 ${done} 部。${AGAIN}`);
      } else {
        // 失敗多半是被限速：退避加倍後重試同一批，太久就放棄
        delay = Math.max(delay * 2, 5000);
        if (delay > 5 * 60 * 1000) throw new Error(`連續失敗，已停止。已移除 ${done} 部。${AGAIN}最後回應：${JSON.stringify(res)}`);
        say(`這批失敗（${JSON.stringify(res)}），${delay / 1000} 秒後重試… 已移除 ${done} / ${hit.length}`);
      }
      if (i < hit.length && !stop) await sleep(delay);
    }
    const msg = `${stop ? '已停止' : '完成'}，${dry ? '模擬' : '移除'} ${done} 部。`
      + (dry ? '沒有實際刪除；要真的刪除，請取消勾選「模擬（不實際刪除）」再按一次。' : '');
    // 這次沒真的刪到這份清單（模擬、或一批都沒成功）就不必重新整理
    if (dirty !== playlistId) return say(msg);
    // 途中離開了這份清單：不要重新整理使用者現在看的頁面
    if (location.pathname !== '/playlist' || listId() !== playlistId) {
      return say(`${msg}離開了原本的清單，所以沒有重新整理；回到那份清單請先重新整理頁面。`);
    }
    // 重新整理讓清單位置與總數歸零重算；結果訊息帶過去顯示
    // sessionStorage 被瀏覽器設定封鎖時會丟錯：照樣重新整理，只是看不到結果訊息
    try { sessionStorage.wlCleanerMsg = msg; } catch (e) { console.warn('[WL cleaner] 無法暫存結果訊息，重新整理後不會顯示', e); }
    say(msg + '重新整理中…');
    location.reload();
  });

  try {
    if (sessionStorage.wlCleanerMsg) {
      say(sessionStorage.wlCleanerMsg + '（頁面已重新整理，上方總數為最新）');
      sessionStorage.removeItem('wlCleanerMsg');
    }
  } catch (e) {
    console.warn('[WL cleaner] 無法讀取上次的結果訊息', e);
  }

  // ---- 只在播放清單頁顯示（YouTube 是 SPA，要聽導覽事件）
  const sync = () => {
    knownSort = null;
    if (location.pathname === '/playlist') document.body.append(host);
    else host.remove();
  };
  document.addEventListener('yt-navigate-finish', sync);
  sync();
})();
