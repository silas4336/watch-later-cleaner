// 在頁面的 MAIN world 執行：要讀 YouTube 元件的 .data，並透過 ytd-app.resolveCommand
// 送出 YouTube 自己的指令（驗證交給 YouTube 的網路層，不必碰 cookie）。
// 不點選單：點選單的作法在背景分頁會失效（YouTube 不渲染彈出選單），而且一次只能刪一部。
(() => {
  if (window.__wlCleaner) return;
  window.__wlCleaner = 1;

  const ITEM = 'ytd-playlist-video-renderer';
  // YouTube 換頁後舊頁面還留在 DOM 裡（外層加 hidden），只看目前這一頁，否則別份清單的影片會混進來一起算
  const $$ = (s) => [...document.querySelectorAll(s)].filter((e) => !e.closest('ytd-page-manager > [hidden]'));
  const items = () => $$(ITEM).filter((e) => e.data?.videoId);
  // YouTube 新版版面的影片：讀不到裡面的資料，只看得出有幾部。連結帶著這份清單的 ID 和 index=；
  // 下方「推薦的播放清單」用同一個元件但沒有 index=，不算。一部影片有好幾個連結，用 index 去重
  const LOCKUP = 'yt-lockup-view-model';
  const linked = (sel) => new Set($$(sel).filter((a) => !a.closest(ITEM)).map((a) => new URL(a.href, location.href).searchParams)
    .filter((q) => q.get('list') === listId()).map((q) => q.get('index'))).size;
  const newRows = () => linked(`ytd-browse ${LOCKUP} a[href*="index="]`);
  const app = () => document.querySelector('ytd-app');
  const listId = () => new URLSearchParams(location.search).get('list');
  // dirtyLists：刪過（或可能刪過）影片的清單 ID。刪過之後「載入下一頁」仍用刪除前的位置，會跳過影片，必須重新整理才能再選
  // runList：正在執行的清單 ID，導覽後 ID 變了就停
  // sortedHead：我們自己切成「最舊在前」並確認過之後，畫面上依序的 setVideoId
  // chipStale：我們送過「最新在前」的指令（確認方向用），畫面上的排序標籤不會跟著變，這一頁之後都不能再信它
  let stop = false, busy = false, sortedHead = null, chipStale = false, runList = null;
  const dirtyLists = new Set();
  // YouTube 回報失敗的清單，以及當時已載入幾部。失敗的那一批會不會其實移除了一部分，沒有驗證過
  const failedLists = new Map();
  // 別的分頁也要知道：失敗的時間記在 localStorage，比這一頁開始載入的時間晚就不能再載入更多來算「最舊 N 部」
  const failedKey = (pid) => `wlCleaner:failed:${pid}`;
  const noteFailed = (pid) => {
    if (!failedLists.has(pid)) failedLists.set(pid, loaded());
    try { localStorage.setItem(failedKey(pid), String(Date.now())); } catch (e) { console.warn('[WL cleaner] 無法通知其他分頁有一批失敗', e); }
  };
  // 失敗之後最多可以用到第幾部；沒有失敗過是不限。別的分頁失敗時這一頁載入了幾部已經無從得知，一律重新整理
  const trusted = (pid) => failedLists.get(pid) ?? (since(failedKey(pid)) ? 0 : Infinity);
  // 別的分頁改過清單後，這一頁載入的位置一樣不準。改過的時間記在 localStorage，比這一頁開始載入的時間晚就要重新整理
  // 用「現在－已經過的時間」算載入時間，不用 performance.timeOrigin：電腦睡眠或校時後它會和 Date.now() 對不起來
  const bornAt = Date.now() - performance.now();
  const changedKey = (pid) => `wlCleaner:changed:${pid}`;
  const markDirty = (pid) => {
    dirtyLists.add(pid);
    try { localStorage.setItem(changedKey(pid), String(Date.now())); } catch (e) { console.warn('[WL cleaner] 無法通知其他分頁這份清單改過了', e); }
  };
  // 送出前先通知別的分頁：收到回應前這一頁被關掉的話，伺服器可能已經刪了，早就開著的分頁不能再照舊位置選。
  // 回傳的函式用在伺服器明確說沒有改到時收回通知；中間有別人又記過就不動
  const announce = (pid) => {
    const key = changedKey(pid);
    try {
      const before = localStorage.getItem(key), mine = String(Date.now());
      localStorage.setItem(key, mine);
      return () => { if (localStorage.getItem(key) === mine) localStorage.setItem(key, before ?? '0'); };
    } catch (e) {
      console.warn('[WL cleaner] 無法通知其他分頁這份清單改過了', e);
      return () => {};
    }
  };
  const isDirty = (pid) => dirtyLists.has(pid) || since(changedKey(pid));
  // 記下的時間是不是在這一頁開始載入之後
  const since = (key) => {
    try {
      const t = Number(localStorage.getItem(key));
      // 比現在還晚的是時鐘被往回調過，不算，否則怎麼重新整理都不能用
      return t >= bornAt && t <= Date.now();
    } catch (e) {
      console.warn('[WL cleaner] 讀不到其他分頁的修改紀錄', e);
      return false;
    }
  };
  // 每個帳號、頻道的稍後觀看 ID 都是 WL，setVideoId 在不同清單之間又會重複：別的分頁換了帳號之後，
  // 這一頁照送的話，移除的可能是新帳號的影片。每一頁載入時記下帳號，最晚向 YouTube 要的那一頁和自己不同就要重新整理。
  // 確認不了的（這一頁或最後載入的那一頁讀不到帳號、localStorage 不能用）一律不送出刪除；預覽、模擬、匯出不會改到清單，照常能用
  // 讀寫記號在 account.js（document_start 就執行）
  const { account, tidy, readMark, claim } = window.__wlAccount;
  let bornAccount = account();
  claim(bornAccount);
  // 載入當下 ytcfg 還沒準備好的話，讀得到時再補記，不必叫使用者重新整理
  const bindAccount = () => {
    if (bornAccount) return;
    bornAccount = account();
    if (bornAccount) claim(bornAccount);
  };
  const ACCOUNT_MSG = '這個分頁打開之後，瀏覽器的 YouTube 換過帳號或頻道，畫面上可能是另一個帳號的清單。請重新整理頁面再操作';
  // 換帳號不一定會打開 www.youtube.com 的分頁（例如在 YouTube Music 或 Google 帳號頁換），那時沒有記號可看。
  // YouTube 的回應會附上實際處理的帳號，和這一頁不同就是換過了；沒有附的不能證明什麼，照記號判斷
  let servedOther = false;
  const noteServed = (j) => {
    const id = tidy(j?.responseContext?.mainAppWebResponseContext?.datasyncId);
    if (bornAccount && id && id !== bornAccount) servedOther = true;
  };
  // 可以確定沒換過帳號時是 null；changed 是確定換過，否則是確認不了
  const accountProblem = () => {
    bindAccount();
    const now = account();
    if (!now) return { why: '讀不到這個分頁登入的 YouTube 帳號，無法確認會刪到誰的清單，所以不送出刪除。請確認已登入並重新整理頁面；如果還是這樣，可能是 YouTube 改版，要等擴充功能更新' };
    if (now !== bornAccount || servedOther) return { changed: true, why: ACCOUNT_MSG };
    let mark;
    try { mark = readMark(); } catch (e) { console.warn('[WL cleaner] 讀不到其他分頁的帳號', e); }
    if (!mark) return { why: '瀏覽器沒有存下帳號記號（youtube.com 的網站資料被封鎖、清除或空間滿了），無法確認別的分頁有沒有換過帳號，所以不送出刪除。請重新整理頁面；如果還是這樣，請到瀏覽器設定允許或清除 youtube.com 的網站資料' };
    if (mark.loading) return { loading: true, why: '之後打開的另一個 YouTube 分頁還沒載入完（或載入到一半就關掉了），無法確認有沒有換過帳號，所以不送出刪除。請重新整理這個頁面再操作' };
    if (mark.id === bornAccount) return null;
    if (mark.id) return { changed: true, why: ACCOUNT_MSG };
    return { why: '之後打開的另一個 YouTube 分頁讀不到登入的帳號，無法確認有沒有換過帳號，所以不送出刪除。請重新整理這個頁面再操作' };
  };
  // 等待中按「停止」或離開清單要立刻醒來；不用短間隔輪詢，背景分頁的計時器鏈會被 Chrome 節流到一分鐘一次
  // 退避等待、等載入、等換排序都登記在這裡，停止時一起叫醒
  const wakers = new Set();
  const pause = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(t); wakers.delete(done); resolve(); };
    const t = setTimeout(done, ms);
    wakers.add(done);
  });
  const halt = () => { stop = true; [...wakers].forEach((w) => w()); };
  // 離開開始時的那份清單（換清單，或點進清單裡的影片到 /watch?list=…）就算切走
  const leftRun = () => location.pathname !== '/playlist' || listId() !== runList;

  // 只靠 MutationObserver 等待：背景分頁的 setTimeout 會被 Chrome 節流到最慢一分鐘一次
  // 按停止時立刻醒來，回傳當下條件是否成立
  // checks：條件不只看畫面、也看 YouTube 的回應時（見 applySort），回應到了要再檢查一次
  const checks = new Set();
  const waitFor = (cond, ms = 30000) => new Promise((resolve) => {
    if (cond()) return resolve(true);
    const finish = (r) => { mo.disconnect(); clearTimeout(t); wakers.delete(onHalt); checks.delete(check); resolve(r); };
    const onHalt = () => finish(cond());
    const check = () => { if (cond()) finish(true); };
    checks.add(check);
    const mo = new MutationObserver(check);
    mo.observe(document.querySelector('ytd-app') || document.body, { childList: true, subtree: true });
    const t = setTimeout(() => finish(cond()), ms);
    wakers.add(onHalt);
  });

  // 別的分頁正在載入時，等它讀得到帳號再判斷：多半是同一個帳號，不必叫使用者重新整理。等不到就照「確認不了」處理
  const accountSettled = () => new Promise((resolve) => {
    const loading = () => Boolean(accountProblem()?.loading);
    if (!loading()) return resolve();
    say('另一個 YouTube 分頁正在載入，等它載入後確認帳號…');
    const finish = () => { removeEventListener('storage', check); clearTimeout(t); wakers.delete(finish); resolve(); };
    const check = () => { if (!loading()) finish(); };
    addEventListener('storage', check);
    const t = setTimeout(finish, 30000);
    wakers.add(finish);
  });

  // ---- edit_playlist 回應：resolveCommand 不回傳結果，只好從 fetch 讀回應確認 STATUS_SUCCEEDED
  // 回應用請求內容（清單 ID＋setVideoId）對應，不用先進先出：逾時後才到的回應、使用者自己在選單移除或儲存影片，
  // 都打同一個網址，照順序配對會把別人的成功當成這一批的成功
  const EDIT_API = '/youtubei/v1/browse/edit_playlist';
  // 已確認移除的 setVideoId，依清單分開（不同清單的 setVideoId 會重複）
  const gone = new Map();
  const isGone = (pid, id) => gone.get(pid)?.has(id) ?? false;
  const keyOf = (ids) => [...ids].sort().join();
  // 正在等回應的那一批，同時最多一批
  let waiter = null;
  // 讀請求內容。第一個 await 之前就要 clone 完，送出後原本的請求就讀不到了
  async function readEdit([input, init]) {
    const raw = init?.body ?? input.clone();
    // 串流讀了就沒了，會害 YouTube 自己的請求送不出去
    if (raw instanceof ReadableStream) throw new Error('請求內容是串流，不能讀');
    const buf = await (typeof raw.arrayBuffer === 'function' ? raw : new Response(raw)).arrayBuffer();
    const [b0, b1] = new Uint8Array(buf);
    const gzip = b0 === 0x1f && b1 === 0x8b;
    const req = await (gzip ? new Response(new Response(buf).body.pipeThrough(new DecompressionStream('gzip'))) : new Response(buf)).json();
    if (!Array.isArray(req?.actions)) throw new Error('請求內容沒有 actions');
    return req;
  }
  // Retry-After 可以是秒數或日期；沒有或看不懂是 undefined（照一般退避）
  const retryAfterMs = (v) => {
    if (!v) return undefined;
    const ms = /^\s*\d+\s*$/.test(v) ? v * 1000 : Date.parse(v) - Date.now();
    return Number.isNaN(ms) ? undefined : Math.max(0, ms);
  };
  // 送出換排序指令之後才發出的請求：lists 是回應裡的清單內容（每個回應一串 setVideoId，照順序），mixed 是使用者這時候也換了別的排序。
  // 哪一個請求記到哪一次指令，在請求送出的當下就決定，遲到的回應不會算到下一個指令頭上
  let heard = null;
  // 不管包在哪一層：換排序的內容可能在 edit_playlist 的回應裡，也可能在之後另一個載入清單的回應裡
  const rowsIn = (j) => (j && typeof j === 'object'
    ? Object.entries(j).flatMap(([k, v]) => (k === 'playlistVideoRenderer' ? [v?.setVideoId] : rowsIn(v))) : []);
  // needProof：從此換排序都要看到對得上的回應內容才算數。看過一次就知道這個頁面看得到，之後畫面變了卻沒有內容就很可疑；
  // 有過沒反應或逾時的指令也一樣，之後畫面的變化可能是它遲來的結果。都沒有的話只看畫面，免得 YouTube 改了回應格式就完全不能用
  let needProof = false;
  const hear = (into, j) => {
    const ids = into || !needProof ? rowsIn(j) : [];
    if (!ids.length) return;
    needProof = true;
    into?.lists.push(ids);
  };
  // 換排序的指令長這樣：playlistEditEndpoint.actions 裡一個 SET_PLAYLIST_VIDEO_ORDER，playlistVideoOrder 是排序的代號（0 手動、1 最新、2 最舊）。
  // 代號只用來分辨是不是同一個排序，讀不到時改看送了幾次
  const sortCode = (actions) => actions?.find?.((x) => x.action === 'ACTION_SET_PLAYLIST_VIDEO_ORDER');
  const noteSort = (into, actions) => {
    const set = into && sortCode(actions);
    if (!set) return;
    into.asked++;
    if (into.code === undefined || set.playlistVideoOrder === undefined ? into.asked > 1 : set.playlistVideoOrder !== into.code) into.mixed = true;
  };
  // w 是送出當下在等的那一批：重試的內容和第一次一樣，要靠它分出是哪一次的回應
  async function track(w, reading, sending, into) {
    const replied = sending.then(
      (r) => {
        const res = { http: r.status, retryAfterMs: retryAfterMs(r.headers.get('retry-after')) };
        return r.clone().json().then((j) => { noteServed(j); hear(into, j); return { ...res, status: j?.status }; }, () => res);
      },
      (e) => ({ network: String(e?.message ?? e) }),
    );
    let req;
    try {
      req = await reading;
    } catch (e) {
      console.warn('[WL cleaner] 讀不到 edit_playlist 的請求內容，無法對應回應', e);
      w?.settle({ unsure: true });
      return;
    }
    const { playlistId: pid, actions } = req;
    noteSort(into, actions);
    const removed = actions.filter((x) => x.action === 'ACTION_REMOVE_VIDEO' && x.setVideoId).map((x) => x.setVideoId);
    const ours = w && !w.seen && w.pid === pid && removed.length === actions.length && w.key === keyOf(removed);
    if (ours) w.seen = true;
    // 移除或搬動過影片，這一頁的位置就不準了，不能再拿來選。使用者自己改的一送出就算，不等結果；加入影片不影響。
    // 只放行認得、不會動到既有影片位置的：加入（ADD），以及換排序、改名稱等設定（SET；換完排序整份清單會重新載入）。
    // 其他一律算改過，包括沒見過的動作（例如「移除看過的影片」，實際名稱沒有驗證過），寧可多重新整理一次
    const moved = actions.some((x) => !/^ACTION_(ADD|SET)_/.test(x.action));
    if (moved && !ours) markDirty(pid);
    const res = await replied;
    if (res.status === 'STATUS_SUCCEEDED') {
      if (!gone.has(pid)) gone.set(pid, new Set());
      removed.forEach((id) => gone.get(pid).add(id));
    }
    if (moved && (res.status === 'STATUS_SUCCEEDED' || !res.status)) markDirty(pid);
    if (ours) w.settle(res);
  }
  // 還沒回來的「載入清單」請求（換排序、下一頁）。換排序前要等它們回來，見 applySort
  const loadingLists = new Set();
  const pending = (reading) => { const p = reading.then(() => { loadingLists.delete(p); [...checks].forEach((f) => f()); }); loadingLists.add(p); };
  const listsSettled = () => new Promise((resolve) => {
    const finish = () => { clearTimeout(t); wakers.delete(finish); resolve(); };
    const t = setTimeout(finish, 60000);
    wakers.add(finish);
    Promise.all(loadingLists).then(finish);
  });
  const origFetch = window.fetch;
  window.fetch = async function (...a) {
    const url = String(a[0]?.url ?? a[0]), into = heard;
    if (!url.includes(EDIT_API)) {
      const got = origFetch.apply(this, a);
      // 換排序、載入下一頁的回應也看得出帳號，不必等到送出第一批才知道。
      // 還沒按按鈕時也要看：使用者自己捲動載入的可能已經是另一個帳號的影片。別的頁面（首頁等）不多讀
      if (url.includes('/youtubei/v1/browse')) {
        pending(got.then((r) => (busy || location.pathname === '/playlist' ? r.clone().json() : null)).then((j) => { noteServed(j); hear(into, j); })
          .catch((e) => console.warn('[WL cleaner] 讀不到這個回應的帳號與內容', e)));
      }
      return got;
    }
    const w = waiter, reading = readEdit(a);
    const sending = origFetch.apply(this, a);
    const tracked = track(w, reading, sending, into).catch((e) => console.error('[WL cleaner]', e));
    // 換排序也走 edit_playlist：不是我們在刪的，一樣要等它回來
    if (!w) pending(tracked);
    return sending;
  };
  // 回傳 { http, status, retryAfterMs }；逾時是 timeout、斷線是 network；連請求都對不上是 unsure（不能當成功，也不能重送）
  const edit = (pid, ids) => new Promise((resolve) => {
    const retract = announce(pid);
    const w = {
      pid, key: keyOf(ids), seen: false,
      settle(res) { clearTimeout(t); if (waiter === w) waiter = null; if (res.status && res.status !== 'STATUS_SUCCEEDED') retract(); resolve(res); },
    };
    const t = setTimeout(() => w.settle(w.seen ? { timeout: true } : { unsure: true }), 60000);
    waiter = w;
    try {
      app().resolveCommand({
        commandMetadata: { webCommandMetadata: { sendPost: true, apiUrl: EDIT_API } },
        playlistEditEndpoint: { playlistId: pid, actions: ids.map((setVideoId) => ({ setVideoId, action: 'ACTION_REMOVE_VIDEO' })) },
      });
    } catch (e) {
      // 頁面元件不見了或 YouTube 自己出錯：不知道送出去了沒有，照「結果不明」停下，之前移除了幾部才不會漏報
      console.error('[WL cleaner] 送出移除指令時出錯', e);
      w.settle({ unsure: true });
    }
  });

  // ---- 排序：隱藏的 sort 元件列出所有選項（標題＋送出用的 endpoint）
  // 用標題認選項，不用固定位置：少一個選項或順序調整時，固定位置會送出別的排序，「最舊 N 部」就會刪錯。
  // 只收「加入清單的日期」，「發布日期（最舊）」不能算。其他語言認不得就中止：endpoint 裡有沒有不隨語言變的參數沒有驗證過，不猜
  const ADDED = '(新增日期|加入日期|添加日期|追加日|dateadded)';
  const OLDEST = new RegExp(`^${ADDED}\\((最舊|最旧|最早|古い順|oldest)\\)$`);
  const NEWEST = new RegExp(`^${ADDED}\\((最新|最近|新しい順|newest)\\)$`);
  // 全形括號、空白、大小寫的差別不算（fold 會做 NFKC 與小寫）
  const titleIs = (re, title) => re.test(fold(title).replace(/\s/g, ''));
  const sortItems = () => $$('yt-sort-filter-sub-menu-renderer').map((e) => e.data?.subMenuItems).find((a) => a?.length) ?? [];
  const order = () => items().map((e) => e.data.setVideoId);
  // 元件已經在畫面上、資料還沒填進來
  const hasBlank = () => $$(ITEM).length > items().length;
  // 等資料填齊；有的一直填不進來也只等 10 秒，照有資料的算
  const filled = () => waitFor(() => !hasBlank(), 10000);
  // 比整段順序而不是只比第一部：換成「手動」或「發布日期（最舊）」時，第一部可能剛好相同
  const startsWith = (head) => { const now = order(); return head.every((id, i) => now[i] === id); };
  const text = (e) => e?.textContent?.replace(/\s+/g, ' ').trim() || '';
  // 畫面上的排序標籤；沒有或不只一個像的是 null
  const chipEl = () => {
    const titles = sortItems().map((s) => s.title);
    const chips = $$('chip-bar-view-model chip-view-model').filter((c) => titles.includes(text(c)));
    return chips.length === 1 ? chips[0] : null;
  };
  const sortChip = () => { const c = chipEl(); return c && text(c); };
  // 使用者用 YouTube 的選單換排序時，標籤可能先變、清單晚一點才換。每次點擊前記下當時的標籤與影片，
  // 標籤變了、畫面上卻還有點擊前的影片，就還不能信標籤
  let beforeClick = null;
  // 每份影片資料第一次看到時在哪份清單（點擊時、以及離開這份清單前都會記）。失效影片可能沒有清單欄位，
  // 換清單時影片只換了一部分的話，要靠它認出上一份清單留下來的
  const seenIn = new WeakMap();
  // 排序標籤的元件是在哪份清單看到的；換清單後 YouTube 重用同一個元件的話，分不出上面寫的是哪一份的排序，記成 null（一律不信）
  const chipIn = new WeakMap();
  const noteSeen = () => {
    if (location.pathname !== '/playlist') return;
    items().forEach((e) => { if (!seenIn.has(e.data)) seenIn.set(e.data, listId()); });
    $$('chip-bar-view-model chip-view-model').forEach((c) => chipIn.set(c, chipIn.has(c) && chipIn.get(c) !== listId() ? null : listId()));
  };
  // 按上一頁、下一頁沒有點擊，最後一次點擊之後才載入的影片會漏記。navigate 事件在網址換掉之前發出，這時畫面上的都還是舊清單的
  navigation.addEventListener('navigate', noteSeen);
  // 「載入更多」的指令還是換排序前的那一個：影片換好了它還沒換的話，載入的會是舊排序的下一頁，「最舊 N 部」後面就接到最新的影片
  const staleMore = (old) => old !== undefined && more() === old;
  const chipAhead = () => beforeClick !== null && beforeClick.chip !== sortChip()
    && (staleMore(beforeClick.more) || items().some((e) => beforeClick.data.has(e.data)));
  document.addEventListener('click', () => {
    if (location.pathname !== '/playlist') return;
    noteSeen();
    if (chipAhead()) return;
    beforeClick = { chip: sortChip(), more: more(), data: new Set(items().map((e) => e.data)) };
  }, true);
  // 現在是不是「最舊在前」，只信兩種看得到的證據：我們自己切換並確認過之後順序沒變，或畫面上的排序標籤。
  // 不看隱藏資料的 selected：使用者從下拉選單換排序後它不會更新，照過期的值算「最舊 N 部」會刪到最新的 N 部
  const knownOldest = () => {
    if (sortedHead?.length && startsWith(sortedHead)) return true;
    if (chipStale || chipAhead()) return false;
    const chip = chipEl();
    return chip !== null && titleIs(OLDEST, text(chip)) && (!chipIn.has(chip) || chipIn.get(chip) === listId());
  };
  const bail = () => {
    if (stop) throw new Error('已停止，沒有刪除任何影片');
    if (leftRun()) throw new Error('已離開原本的清單，沒有刪除任何影片');
  };
  // 送出排序指令，等畫面上原本的影片資料全部換掉（只看第一部的話，新舊混在一起時就會誤以為換好了）。回傳：
  // before：送出前一刻的畫面。要在這裡記：等別的清單回來的時候畫面可能變過，那次變化不能算成這個指令的效果
  // swapped：false 是送出後畫面完全沒動。多半是已經在這個排序、YouTube 就不重新載入；不算錯，但也不能證明什麼，由呼叫端確認
  // 送出後收到了清單內容的話，畫面要和它對得上才算換好：使用者剛用選單換了別的排序時，那次的畫面可能這時候才出現
  const UNSURE = '無法確認清單是不是「最舊在前」，沒有刪除任何影片。請在 YouTube 的排序選單選「新增日期（最新）」，等清單換好、重新整理頁面後再按一次';
  async function applySort(which) {
    const found = sortItems().filter((s) => titleIs(which, s.title));
    const ep = found.length === 1 && found[0].serviceEndpoint;
    if (!ep) {
      throw new Error(`找不到「新增日期（${which === OLDEST ? '最舊' : '最新'}）」這個排序選項，沒有刪除任何影片。`
        + '「刪除最舊」「保留最新」只支援中文、英文、日文介面，請先把 YouTube 的語言改成其中一種再試；其他條件不受影響');
    }
    // 使用者捲到底時 YouTube 會自己載入舊排序的下一頁；比換排序晚回來的話會接在新清單後面，「最舊 N 部」就選到最新的影片
    if (loadingLists.size) {
      await listsSettled();
      bail();
      if (loadingLists.size) throw new Error('YouTube 還在載入清單，現在換排序可能會混到舊的影片，沒有刪除任何影片。請等載入完或重新整理後再試');
    }
    sortedHead = null;
    if (which === NEWEST) chipStale = true;
    const before = snap(), old = new Set(items().map((e) => e.data)), oldMore = more();
    const told = heard = { code: sortCode(ep.playlistEditEndpoint?.actions)?.playlistVideoOrder, asked: 0, lists: [], mixed: false };
    // 收到的內容接起來（自動載入的下一頁接在後面；同一份給兩次不影響）就是整個畫面：畫面上不能有內容裡沒有的影片，順序也要相同，
    // 每一份內容都要有大半在畫面上。不要求每一部都在：有的可能沒有顯示出來
    const matched = () => {
      const shown = new Set(order());
      return [...new Set(told.lists.flat())].filter((id) => shown.has(id)).join() === [...shown].join()
        && told.lists.every((ids) => ids.filter((id) => shown.has(id)).length * 2 > ids.length);
    };
    const done = () => {
      if (told.mixed) return true;
      const now = items();
      return now.length > 0 && !loadingLists.size && !staleMore(oldMore) && !now.some((e) => old.has(e.data)) && (told.lists.length ? matched() : !needProof);
    };
    // YouTube 還有動靜：請求還沒回來，或回應給了和畫面不同的內容、還沒顯示出來
    const coming = () => loadingLists.size > 0 || (told.lists.length > 0 && !matched());
    let swapped;
    try {
      app().resolveCommand(ep);
      // 4 秒內沒有動靜就不必乾等 30 秒：和刪除是同一種指令，要送的話馬上就會送
      swapped = await waitFor(done, 4000);
      if (!swapped && !stop && coming()) swapped = await waitFor(done, 26000);
    } finally {
      heard = null;
    }
    // 資料可能分幾次填進來，先等齊再比順序；等不到就照有資料的比，比不出來由 reordered 擋下
    if (swapped) await filled();
    else needProof = true;
    bail();
    if (told.mixed) throw new Error('確認排序的時候清單又被換成別的排序，沒有刪除任何影片。請再按一次');
    // 換到一半、或還在路上：不知道畫面是哪個排序的，不能往下
    const now = items();
    if (!swapped && (coming() || more() !== oldMore || now.length !== old.size || !now.every((e) => old.has(e.data)))) {
      throw new Error(coming() ? '切換排序逾時，沒有刪除任何影片。請重新整理頁面後再試' : UNSURE);
    }
    return { before, swapped };
  }
  // 順序真的換了嗎：第一部不同，而且兩邊都有的影片相對順序也變了。
  // 只看第一部的話，排序沒生效、重新載入時剛好有新影片加在最上面（或第一部剛被移除），也會被當成換好了
  // 共同的影片不到兩部時比不出相對順序：兩邊資料都齊才能當成「整頁換成別的影片」，
  // 有元件還沒資料的話，第一部不同可能只是真正的第一部還沒填進來
  const snap = () => ({ ids: order(), blank: hasBlank() });
  const reordered = ({ ids: from, blank: b1 }, { ids: to, blank: b2 }) => {
    const at = new Map(to.map((id, i) => [id, i]));
    const shared = from.filter((id) => at.has(id)).map((id) => at.get(id));
    return from[0] !== to[0] && (shared.length < 2 ? !b1 && !b2 : shared.some((x, i) => i > 0 && x < shared[i - 1]));
  };
  // 開頭一段完全相同（載入的頁數可能不同，比短的那一邊）。只比第一部的話，換成別的排序時可能剛好相同
  const sameHead = ({ ids: x }, { ids: y }) => x.slice(0, y.length).every((id, i) => id === y[i]);
  // resorted：這次真的把使用者的排序換掉了。這個設定會留在 YouTube 上，要在結果裡說
  let resorted = false;
  // 回傳確認過是「最舊在前」的順序；空清單或影片還沒顯示時是空陣列（沒有東西可以確認）
  async function sortOldestFirst(say) {
    resorted = false;
    // 有清單還在載入時分不出是哪個排序的（使用者可能剛換過）：不信現在的畫面，等它回來後重新切一次
    if (!loadingLists.size && knownOldest()) return order();
    if (!items().length) return [];
    // 畫面還是上一份清單時，接著換成這份清單的影片會被誤認成「排序換好了」，
    // 其實還是原本的順序（可能是最新在前），「刪除最舊 N 部」就會刪到最新的
    assertOwned(items());
    say('切換排序為「新增日期（最舊）」…');
    const first = await applySort(OLDEST);
    resorted = first.swapped && reordered(first.before, snap());
    // 影片元件先出現、資料晚一點才填進來時，有資料的可能暫時只有一部，不能當成「只有一部的清單」而跳過確認
    if (!resorted && ($$(ITEM).length > 1 || more())) {
      // 順序沒變：可能本來就是最舊在前（YouTube 收到同一個排序多半不重新載入），也可能指令沒生效。
      // 切到「最新」再切回來，順序有跟著變才算數
      say('確認排序方向…');
      // 剛才完全沒有反應的話，也可能只是很慢：它的結果要是拖到下一步才出現，每一步都差一拍，看起來一樣有跟著變（見 needProof）
      const { before: start, swapped } = await applySort(NEWEST);
      if (!swapped) throw new Error(UNSURE);
      const newest = snap();
      const back = await applySort(OLDEST);
      if (!back.swapped) throw new Error('切回「新增日期（最舊）」時沒有反應，沒有刪除任何影片。清單現在可能是「新增日期（最新）」，請再按一次；還是不行就重新整理頁面');
      const oldest = snap();
      // 原本是最舊在前就要變回原本的樣子；不然原本就要是最新在前（第一次的指令沒生效，這次才換過來）。兩個都不是就不知道發生了什麼事
      resorted = sameHead(start, newest);
      if (!reordered(newest, oldest) || !(resorted || sameHead(start, oldest))) throw new Error(UNSURE);
    }
    return (sortedHead = order());
  }

  // 回傳是否載入到需要的數量（或整份清單）；逾時或按停止時是 false
  const more = () => $$('ytd-continuation-item-renderer')[0]?.data?.continuationEndpoint;
  // 同一頁可能被載入兩次（使用者捲到底時 YouTube 自己也在載入），重複的不算數量
  const loaded = () => new Set(items().map((e) => e.data.setVideoId ?? e.data.videoId)).size;
  async function load(say, need = Infinity) {
    while (!stop && loaded() < need) {
      const c = more();
      if (!c) break;
      const n = loaded();
      say(`載入中… 已載入 ${n} 部`);
      app().resolveCommand(c);
      if (!(await waitFor(() => loaded() > n, 30000))) break;
    }
    // 最後一頁的資料可能只填了一部分，不等的話後面幾部會漏掉
    if (!stop) await filled();
    // 還有「載入更多」的元件就不算載入完，就算裡面的指令讀不到（例如 YouTube 改欄位）
    return loaded() >= need || !$$('ytd-continuation-item-renderer').length;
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
    // 只有看得出確切進度（大於 0%）才算有看過，完全沒有觀看標記才算沒看過。有標記卻是 0%、沒有百分比、只有「已觀看」字樣，
    // 或整個標記欄位都沒有時是 null（看不出來，三種觀看狀態都不選），不能當成 0：「沒看過」會選中點開過的影片
    watched: (() => {
      if (!Array.isArray(d.thumbnailOverlays)) return null;
      const marks = d.thumbnailOverlays.filter((x) => x?.thumbnailOverlayResumePlaybackRenderer || x?.thumbnailOverlayPlaybackStatusRenderer);
      if (!marks.length) return 0;
      const percent = Number(marks.find((x) => x.thumbnailOverlayResumePlaybackRenderer)?.thumbnailOverlayResumePlaybackRenderer.percentDurationWatched);
      return percent > 0 ? percent : null;
    })(),
    ageDays: (() => {
      const m = runs(d.videoInfo).match(AGE_RE);
      return m ? m[1] * UNIT[m[2].toLowerCase()] : null;
    })(),
    // 還沒開始的首播、直播現在不能播，但之後會能播，不算「無法播放的影片」（清單裡的實際資料沒有驗證過，寧可少選）
    playable: d.isPlayable !== false || Boolean(d.upcomingEventData),
  });

  // 關鍵字比對前統一成 NFKC＋小寫：全形英數「ＡＢＣ」、全形空白、半形片假名都能對到一般寫法
  // 標題裡看不見的字元（零寬空白、軟連字號等）去掉、連續空白併成一個，否則「排除（保留）含」會漏掉該保留的影片
  // 長得一樣、輸入法打不出來的標點也統一：彎引號與直引號（Don’t／Don't）、各種橫線、波浪號（〜／～）、人名間隔號（‧／・／·）
  const SAME = [[/[‘’‛′ʼ]/g, "'"], [/[“”‟″]/g, '"'], [/[‐‑‒–—―−]/g, '-'], [/[〜∼]/g, '~'], [/[‧・•∙⋅]/g, '·']];
  const fold = (s) => SAME.reduce((t, [re, to]) => t.replace(re, to), String(s ?? '')).normalize('NFKC')
    .replace(/･|・/g, '·').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/\s+/g, ' ').toLowerCase();
  const WATCH = { any: (w) => true, seen: (w) => w > 0, done: (w) => w >= 90, unseen: (w) => w === 0 };
  // i 是在「最舊在前」排序下的位置，n 是總數；全部條件 AND
  const matches = (v, i, n, f) => {
    if (f.oldest && i >= f.oldest) return false;
    if (f.keep && n - 1 - i < f.keep) return false;
    if (!WATCH[f.watch](v.watched)) return false;
    // 標題、頻道分開比對：串成一個字串時「python tips」會跨欄位對到標題「Learn Python」＋頻道「Tips Daily」
    const hay = [fold(v.title), fold(v.channel)];
    const has = (k) => hay.some((s) => s.includes(k));
    if (f.kw.length && !f.kw.some(has)) return false;
    // 標題或頻道讀不出來（例如 YouTube 改欄位）就無法確認是不是該保留的，不選；失效的影片本來就沒有頻道，只看標題
    if (f.nokw.length && (!hay[0].trim() || (!hay[1].trim() && v.playable) || f.nokw.some(has))) return false;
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
  const number = (raw, label, integer, field) => {
    const s = String(raw ?? '').trim();
    if (s === '') return 0;
    const n = Number(s);
    if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
      throw fieldError(field, `「${label}」要填 0 以上的${integer ? '整數' : '數字'}，或留白`);
    }
    return n;
  };
  // 「刪除最舊 0 部」「長度小於 0 分鐘」照字面是一部都不選。當成不限的話，搭配其他條件時反而會選到更多，所以要求留白
  const limit = (raw, label, integer, field) => {
    const n = number(raw, label, integer, field);
    if (n === 0 && String(raw ?? '').trim() !== '') throw fieldError(field, `「${label}」填 0 不會選到任何影片；不限制的話請留白`);
    return n;
  };
  // 先 NFKC 再切：全形逗號「，」與頓號「、」也當分隔
  const keywords = (raw) => fold(raw).split(/[,、]/).map((s) => s.trim()).filter(Boolean);
  const parseFilters = (v) => {
    const watch = String(v.watch ?? 'any');
    if (!Object.hasOwn(WATCH, watch)) throw fieldError('watch', '「觀看狀態」的選項不正確');
    return {
      oldest: limit(v.oldest, '刪除最舊 N 部', true, 'oldest'),
      keep: number(v.keep, '保留最新 N 部', true, 'keep'),
      watch,
      age: number(v.age, '發布超過 N 天', false, 'age'),
      shorter: limit(v.shorter, '長度小於 N 分鐘', false, 'shorter'),
      longer: number(v.longer, '長度大於 N 分鐘', false, 'longer'),
      kw: keywords(v.kw),
      nokw: keywords(v.nokw),
      unplayable: v.unplayable === true,
    };
  };
  // 每批填 0 或留白用預設 100 部，上限 200；間隔留白是 3 秒、上限 1 小時
  // （沒有上限時，超過 2^31-1 毫秒的 setTimeout 會溢位成立刻觸發，等於 0 秒連發）
  const MAX_GAP = 3600;
  const runSettings = (v) => {
    const gap = String(v.gap ?? '').trim() === '' ? 3 : number(v.gap, '每批間隔（秒）', false, 'gap');
    if (gap > MAX_GAP) throw fieldError('gap', `「每批間隔（秒）」最多 ${MAX_GAP} 秒`);
    return { size: Math.min(number(v.size, '每批刪幾部', true, 'size') || 100, 200), gapMs: gap * 1000 };
  };
  // 匯出 CSV：標題、頻道是上傳者取的，開頭是 = + - @ 的儲存格會被試算表當公式執行，前面補 ' 當成文字
  const csvCell = (s) => `"${String(s ?? '').replace(/^[=+@\t\r-]/, "'$&").replace(/"/g, '""')}"`;
  // 這批失敗多半是被限速：重試等待加倍、至少 5 秒；超過 5 分鐘就放棄（回傳 null）
  // 呼叫端的 retry 與「每批間隔」分開、從 0 起算（5、10…160 秒，共重試 6 次），實際等待取 max(間隔, retry)：
  // 以前直接拿間隔加倍，間隔設超過 150 秒時第一次失敗就放棄、完全不重試
  const backoff = (delay) => {
    const d = Math.max(delay * 2, 5000);
    return d > 5 * 60 * 1000 ? null : d;
  };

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

  // 面板收合狀態記在 YouTube 網域的 localStorage；瀏覽器封鎖儲存時照預設展開
  const OPEN_KEY = 'wlCleaner:open';
  const wasOpen = () => { try { return localStorage.getItem(OPEN_KEY) !== '0'; } catch { return true; } };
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
      small { color: #aaa } #st { margin-top: 6px; white-space: pre-wrap; overflow-wrap: anywhere }` }),
    h('details', { className: 'p', open: wasOpen(), lang: 'zh-Hant' },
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
      h('small', { textContent: '條件同時成立才會被選中；沒設任何條件不會選影片，「排除（保留）含」只會保護、不算條件。' }),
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
  // 執行中用 aria-disabled 而不是 disabled：disabled 會把焦點從剛按的按鈕踢走，鍵盤使用者得從頁首重新找回面板
  const setBusy = (b) => {
    busy = b;
    ['prev', 'csv', 'del'].forEach((id) => $(id).setAttribute('aria-disabled', String(b)));
    $('stop').setAttribute('aria-disabled', String(!b));
  };
  setBusy(false);
  // 有錯的欄位標成 aria-invalid、說明連到狀態列，並把焦點移過去（WCAG 3.3.1）；不給 ID 就只清掉之前的標記
  const markInvalid = (id) => {
    ['oldest', 'keep', 'watch', 'age', 'shorter', 'longer', 'size', 'gap'].forEach((f) => ['aria-invalid', 'aria-describedby'].forEach((a) => $(f).removeAttribute(a)));
    if (!id) return;
    $(id).setAttribute('aria-invalid', 'true');
    $(id).setAttribute('aria-describedby', 'st');
    $(id).focus();
  };
  // 面板在 shadow DOM 裡，按鍵傳到 YouTube 時目標會變成面板外框，分不出是在欄位裡打字，全頁快捷鍵（例如 / 跳到搜尋框）可能會被觸發：
  // 從欄位出來的按鍵不往外傳
  for (const type of ['keydown', 'keypress', 'keyup']) {
    host.addEventListener(type, (e) => {
      if (e.composedPath()[0].matches?.('input[type=text], input[type=number], select')) e.stopPropagation();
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

  // 畫面上的影片要真的屬於正在處理的這份清單
  const assertOwned = (rows) => {
    const owners = rows.map((e) => e.data.navigationEndpoint?.watchEndpoint?.playlistId);
    const left = rows.some((e, i) => !owners[i] && seenIn.has(e.data) && seenIn.get(e.data) !== runList);
    if (left || owners.some((id) => id && id !== runList)) {
      throw new Error('畫面上還是別份清單的影片，請等頁面載入完或重新整理後再試');
    }
    // 個別影片（例如已失效的）可能沒有這個欄位，只要同一批裡有別部能證明是這份清單就放行；一部都證明不了就不刪
    if (rows.length && !owners.includes(runList)) {
      throw new Error('無法確認畫面上的影片屬於這份清單，沒有刪除任何影片。可以重新整理試一次；如果還是這樣，代表這些影片的資料不足以確認，請在 YouTube 上手動移除');
    }
  };

  // deleting：之後會真的送出刪除，帳號確認不了就不必載入整份清單了
  async function select(f, deleting = false) {
    // 「排除（保留）含」只會讓影片不被刪，不算選取條件：只填它時若照樣選取，等於選中整份清單
    if (!(f.oldest || f.keep || f.watch !== 'any' || f.age || f.shorter || f.longer || f.kw.length || f.unplayable)) {
      say(f.nokw.length ? '「排除（保留）含」只會保護影片，請再設定至少一個選取條件' : '請至少設定一個條件');
      return { hit: [] };
    }
    const checkAccount = async () => {
      await accountSettled();
      const problem = accountProblem();
      // 已按停止的不會送出，由呼叫端說「已停止」
      if (problem && ((deleting && !stop) || problem.changed)) throw new Error(problem.why);
      return problem;
    };
    await checkAccount();
    if (isDirty(listId())) {
      // 從別的頁面點進來時清單可能其實是新的，但 YouTube 也可能沿用快取的舊頁，分不出來就一律要求重新整理
      throw new Error('這個分頁打開之後，這份清單被修改過，畫面上的影片可能是舊的。請重新整理頁面再操作');
    }
    if (!app()?.resolveCommand) throw new Error('找不到 YouTube 頁面元件，請重新整理後再試');
    // 一部都讀不到、卻有這份清單的影片連結：換了版面。元件名稱以後可能再變，所以不限定是哪一種；只有一個的話可能是上方「全部播放」的連結
    if (!items().length && (newRows() || linked('ytd-browse a[href*="index="]') > 1)) {
      throw new Error('這份清單用的是 YouTube 新版版面，這個擴充功能還讀不到裡面的影片，沒有刪除任何影片。重新整理後還是這樣的話，要等擴充功能更新，請先在 YouTube 上手動移除');
    }
    // 只有這兩個條件看順序；其他條件不必動使用者的排序設定，認不得排序選項的介面語言也能用
    const ordered = Boolean(f.oldest || f.keep);
    if (!sortItems().length) {
      if (!items().length) throw new Error('這頁不是可編輯的播放清單');
      if (ordered) throw new Error('讀不到 YouTube 的排序選單（不是自己的清單，或 YouTube 改版了），沒有刪除任何影片。「刪除最舊」「保留最新」要靠它，其他條件不受影響');
    }
    // 開頭那幾部的資料晚一點才填進來時，下面記的順序會少了它們，之後就會誤報「順序變了」
    await filled();
    // 等的時候按了停止或離開清單：不能再去動使用者的排序
    if (stop && ordered) throw new Error('已停止，沒有刪除任何影片');
    const head = ordered ? await sortOldestFirst(say) : order();
    // 只限「刪除最舊 N 部」時，最上面 N 部就夠了，不必載入整份清單
    const onlyOldest = f.oldest && !f.keep;
    const complete = await load(say, onlyOldest ? f.oldest : Infinity);
    // 載入要好幾分鐘，途中換了帳號的話，後面載入的可能是另一個帳號的影片，不能拿來選，也不能匯出當備份
    const unconfirmed = await checkAccount();
    // 載入途中使用者自己移除或搬動了影片：下一頁會跳過影片，位置已經不準
    if (isDirty(runList)) throw new Error('清單在載入途中被修改過，沒有刪除任何影片。請重新整理頁面再操作');
    // 之前失敗的那一批如果移除了一部分，之後才載入的頁面會跳過幾部，「最舊 N 部」就會往後多選。內容條件和順序無關，不受影響
    if (f.oldest && loaded() > trusted(runList)) {
      throw new Error('之前有一批移除失敗，之後才載入的影片位置可能不準，沒有刪除任何影片。請重新整理頁面再操作');
    }
    // 載入途中切走：畫面上已經是別的清單的影片，不能拿來算
    if (leftRun()) throw new Error('已離開原本的清單，沒有刪除任何影片');
    // 同一部重複出現時只看第一個：重複的若佔了「保留最新 N 部」的名額，該保留的影片會因為另一個元件而被選中
    const seen = new Set();
    const nodes = $$(ITEM).filter((e) => {
      const id = e.data?.videoId && e.data.setVideoId;
      return !id || (!seen.has(id) && seen.add(id));
    });
    const all = nodes.filter((e) => e.data?.videoId);
    if (all.some((e) => !e.data.setVideoId)) {
      throw new Error('影片資料裡沒有 setVideoId（批次移除要用的代號），沒有刪除任何影片。可能不是自己的清單，或 YouTube 換成了新版版面');
    }
    // 讀不到的影片可能就是最舊或最新的那幾部，位置算不準
    const unread = newRows();
    if (ordered && unread) {
      throw new Error(`清單裡有 ${unread} 部是 YouTube 新版版面的影片，這個擴充功能讀不到，算不準哪些最舊、哪些最新，沒有刪除任何影片。其他條件不受影響`);
    }
    // 換頁時網址先變、影片後換。setVideoId 在不同清單之間會重複，拿舊清單的 ID 去刪新清單可能刪到別的影片
    assertOwned(all);
    // 載入要好幾分鐘，途中使用者可能換排序；開頭那一段順序變了就不能再當成「最舊在前」
    if ((ordered && !head.length && all.length) || !startsWith(head)) throw new Error('清單順序在載入途中變了，沒有刪除任何影片，請再試一次');
    // 剛切換完時可能只有開頭幾部有資料，記下完整的順序，之後換了排序、開頭剛好相同時才認得出來
    if (ordered && sortedHead) sortedHead = order();
    // 還沒有資料的元件：算「最舊 N 部」時佔名額，算「保留最新 N 部」時不佔，兩邊都寧可少刪
    let newer = all.length;
    // undated：其他條件都符合、只因為讀不出發布時間而沒選的部數（多半是介面語言不支援）
    let undated = 0;
    const hit = nodes.filter((e, i) => {
      if (!e.data?.videoId) return false;
      const v = info(e.data), n = i + newer--;
      if (f.age && v.ageDays === null && matches(v, i, n, { ...f, age: 0 })) undated++;
      return matches(v, i, n, f);
    });
    all.forEach((e) => { e.style.outline = ''; });
    hit.forEach((e) => { e.style.outline = '3px solid #e74c3c'; });
    // 載入逾時或中途停止時，結果只含已載入的部分，要講清楚，免得以為整份清單都檢查過了
    const blank = nodes.length - all.length;
    const notes = [
      ...(unconfirmed ? ['現在無法確認 YouTube 帳號，不能刪除，影片也可能不是目前帳號的'] : []),
      ...(complete ? [] : ['清單沒有載入完整，結果只含已載入的部分']),
      ...(blank ? [`有 ${blank} 部影片還沒有資料，沒有檢查到`] : []),
      ...(unread ? [`有 ${unread} 部是 YouTube 新版版面的影片，讀不到，沒有檢查到`] : []),
      ...(all.length ? [] : ['畫面上沒有影片：清單是空的，或還沒載入完']),
      ...(undated ? [`有 ${undated} 部讀不出發布時間，沒有選（只支援中文、英文、日文介面）`] : []),
    ];
    const partial = notes.length ? '注意：' + notes.join('；') : '';
    const watchedN = hit.filter((e) => info(e.data).watched > 0).length;
    say(`已載入 ${all.length} 部${onlyOldest ? '（只載入需要的部分）' : ''}，符合 ${hit.length} 部（紅框），其中有看過 ${watchedN} 部${partial && '。' + partial}`
      + (ordered && resorted ? '\n清單排序已切成「新增日期（最舊）」，這個設定會留在 YouTube 上，之後可以自己改回來。' : ''));
    return { hit, ordered, partial };
  }

  // 確認框裡的影片標題：去掉會弄亂排版的換行與方向控制字元，太長就截短
  const shortTitle = (e) => {
    const t = [...info(e.data).title.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim()];
    return `「${t.length > 50 ? t.slice(0, 50).join('') + '…' : t.join('') || '（沒有標題）'}」`;
  };
  // 列出頭尾兩部，讓人看得出是不是從想刪的那一頭開始
  const confirmText = ({ hit, ordered, partial }) => [
    `確定要從清單永久移除 ${hit.length} 部影片？此動作無法復原。`,
    '',
    ...(hit.length > 1
      ? [`${ordered ? '最早加入' : '第一部'}：${shortTitle(hit[0])}`, `${ordered ? '最晚加入' : '最後一部'}：${shortTitle(hit.at(-1))}`]
      : [shortTitle(hit[0])]),
    ...(partial ? ['', partial + '。'] : []),
  ].join('\n');

  const run = (fn) => async () => {
    if (busy) return say('上一個動作還在進行，請等它結束或先按「停止」');
    setBusy(true); stop = false; runList = listId();
    markInvalid(null);
    try {
      // 同一份清單同時只讓一個分頁操作（預覽也會換排序、載入清單）。用 Web Locks：分頁關掉或當掉時瀏覽器會自己放開
      await navigator.locks.request(`wlCleaner:${runList}`, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('另一個分頁正在處理這份清單，請等它結束再操作');
        await fn();
      });
    } catch (e) { say('錯誤：' + e.message); console.error('[WL cleaner]', e); markInvalid(e.field); }
    setBusy(false);
  };

  $('prev').onclick = run(() => select(filters()));
  $('stop').onclick = () => {
    if (!busy) return say('目前沒有進行中的動作');
    halt();
    say(waiter ? '停止中…（已送出的這一批收不回來，等 YouTube 回應，最多 60 秒）' : '停止中…');
  };

  $('csv').onclick = run(async () => {
    const { hit, partial } = await select(filters());
    if (!hit.length) return;
    if (stop) return say('已停止，沒有匯出');
    const rows = hit.map((e) => {
      const v = info(e.data);
      return [e.data.videoId, v.title, v.channel, v.seconds, v.watched, runs(e.data.videoInfo), `https://www.youtube.com/watch?v=${e.data.videoId}`].map(csvCell).join(',');
    });
    const blob = new Blob(['﻿videoId,標題,頻道,秒數,觀看%,資訊,網址\n' + rows.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    h('a', { href: url, download: `watch-later-${Date.now()}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    // 匯出常被當成刪除前的備份：載入不完整的提醒不能被這句蓋掉
    say(`已匯出 ${hit.length} 部${partial && '。' + partial}`);
  });

  const AGAIN = '請重新整理頁面看目前的總數，再按一次可以接著刪。';
  $('del').onclick = run(async () => {
    // 先檢查每批筆數與間隔，免得載入整份清單後才發現填錯
    const { size, gapMs } = runSettings({ size: val('size'), gap: val('gap') });
    // 載入途中改了「模擬」或「確認」：以比較安全的那個為準，按下時是模擬就不會變成真的刪
    const dry0 = $('dry').checked, ask0 = $('ask').checked;
    const wanted = filters();
    const picked = await select(wanted, !dry0);
    const { hit } = picked;
    if (stop) return say('已停止，沒有刪除任何影片。');
    // 載入要好幾分鐘，途中改了條件（例如補上「排除」）的話，照舊條件刪會刪到想留的
    if (JSON.stringify(filters()) !== JSON.stringify(wanted)) throw new Error('篩選條件在載入途中改過，沒有刪除任何影片。請再按一次');
    if (!hit.length) return;
    // 現在就記下 ID：YouTube 會重用清單元件，刪除途中換排序的話，同一個元件的 data 會變成別部影片
    const ids = hit.map((e) => e.data.setVideoId);
    const dry = dry0 || $('dry').checked;
    if (!dry && (ask0 || $('ask').checked)) {
      if (!confirm(confirmText(picked))) return say('已取消，沒有刪除任何影片。');
      // 確認框開著時這個分頁整個停住，別的分頁改的 localStorage 還沒傳過來，馬上讀會是舊的帳號記號
      //（真的 Chrome 實測，換了帳號仍會送出一批）。讓瀏覽器先處理完積著的通知再往下
      await pause(200);
      // 確認框可能開了很久，這段時間別的分頁移除或搬動過影片的話，框裡列的已經不是現在的清單
      if (isDirty(runList)) throw new Error('確認框開著時清單被修改過，沒有刪除任何影片。請重新整理頁面再操作');
    }
    // 清單 ID 在開始時固定：中途換到別的清單（YouTube 是 SPA）時，不能拿新網址的 ID 送出這份清單的 setVideoId
    const pid = runList;
    // pace：目前的每批間隔，被限速（429）之後拉長，這次執行都不再縮回去
    // unknown：送出後沒有收到結果的那一批 ID，停止或放棄時要講清楚，不能只說「移除 0 部」
    let unknown = [];
    const lostNote = () => {
      const lost = unknown.filter((id) => !isGone(pid, id)).length;
      return lost ? `另有 ${lost} 部已送出但沒有收到結果，可能也移除了，請以清單上方的總數為準。` : '';
    };
    let done = 0, pace = gapMs, delay = gapMs, retry = 0;
    // 重試送出後才收到上一次遲到的成功：那幾部已經移除了，不管接著是報錯還是停止都要算進去
    const removed = () => done + unknown.filter((id) => isGone(pid, id)).length;
    for (let i = 0; i < hit.length && !stop; ) {
      if (!dry) await accountSettled();
      if (stop) break;
      // 網址可能先換了、導覽事件還沒到：每批送出前再確認一次還在原本的清單
      if (!dry && leftRun()) { halt(); break; }
      // 確認框開著、或等下一批的時候，別的分頁都可能換了帳號；確認不了也不送
      const account1 = !dry && accountProblem();
      if (account1) throw new Error(`${account1.why}。已停止，已移除 ${removed()} 部。${lostNote()}`);
      const chunk = hit.slice(i, i + size);
      if (dry) {
        done += chunk.length;
        i += chunk.length;
        say(`模擬 ${done} / ${hit.length}`);
        continue;
      }
      // 已確認移除的不再送：上一次逾時、之後才收到成功，或使用者自己移除了
      const left = ids.slice(i, i + size).filter((id) => !isGone(pid, id));
      const res = left.length ? await edit(pid, left) : { status: 'STATUS_SUCCEEDED' };
      // 沒有收到結果（逾時、回應不是 JSON）時伺服器可能已經刪了，一樣要重新整理才能再選
      if (!res.status) markDirty(pid);
      else if (res.status !== 'STATUS_SUCCEEDED') noteFailed(pid);
      // 沒有結果的那次之後，重試得到明確的失敗也不能證明那次沒刪到（影片已經不在時，重試本來就會失敗），要成功才算有結果
      // 被拒絕（4xx，例如沒有權限、請求格式不對）或被限速（429）是伺服器沒有執行，不算結果不明；但更早那次沒收到結果的仍然要說
      const denied = res.http >= 400 && res.http < 500 && res.http !== 408 && res.http !== 429;
      if (!res.status && !denied && res.http !== 429) unknown = left;
      else if (res.status === 'STATUS_SUCCEEDED') unknown = [];
      if (res.unsure) {
        throw new Error(`無法確認這一批 ${left.length} 部的結果（可能已經移除），已停止。之前已移除 ${done} 部。請重新整理頁面，用上方總數核對`);
      }
      // 最後一批（多半只有一批）之後不會再檢查帳號，這裡就要說，不能報成「完成」
      if (servedOther) {
        const hurt = res.status === 'STATUS_FAILED' ? '這一批沒有移除' : '這一批可能移除了那個帳號清單裡的影片，請換到那個帳號檢查';
        throw new Error(`YouTube 的回應顯示瀏覽器已經換過帳號或頻道，${left.length} 部是用另一個帳號送出的，已停止。${hurt}。之前已移除 ${done} 部。${lostNote()}請重新整理頁面再操作`);
      }
      if (res.status === 'STATUS_SUCCEEDED') {
        markDirty(pid);
        chunk.forEach((e) => e.remove());
        done += chunk.length;
        i += chunk.length;
        // 加一點隨機，不要每批都固定間隔；只會變長，不會比設定的短
        delay = pace * (1 + Math.random() * 0.2);
        retry = 0;
        say(`已移除 ${done} / ${hit.length}`);
      } else if (denied) {
        // 不是自己的清單、登出了、或 YouTube 不收這種請求：重試也不會成功
        const why = res.http === 401 || res.http === 403 ? '沒有權限修改這份清單' : 'YouTube 拒絕了刪除請求';
        throw new Error(`${why}（HTTP ${res.http}），已停止。已移除 ${removed()} 部。${lostNote()}${AGAIN}`);
      } else {
        // 退避後重試同一批，太久就放棄
        const next = backoff(retry);
        if (next === null) throw new Error(`連續失敗，已停止。已移除 ${removed()} 部。${lostNote()}${AGAIN}最後回應：${JSON.stringify(res)}`);
        retry = next;
        if (res.http === 429) pace = Math.max(pace, Math.min(Math.max(pace * 2, 10000), 60000));
        // YouTube 要求等更久就照它的；要等超過一小時就不掛著等
        if (res.retryAfterMs > MAX_GAP * 1000) {
          throw new Error(`YouTube 要求等 ${Math.ceil(res.retryAfterMs / 60000)} 分鐘再試，已停止。已移除 ${removed()} 部。${lostNote()}請之後重新整理頁面再繼續`);
        }
        delay = Math.max(pace, retry, res.retryAfterMs ?? 0);
        say(`這批失敗（${JSON.stringify(res)}），${Math.ceil(delay / 1000)} 秒後重試… 已移除 ${removed()} / ${hit.length}`);
      }
      if (i < hit.length && !stop) await pause(delay);
    }
    const msg = `${stop ? '已停止' : '完成'}，${dry ? '模擬' : '移除'} ${removed()} 部。`
      // 預設是模擬，第一次用很容易以為已經刪了
      + (dry ? '沒有實際刪除；要真的刪除，請取消勾選「模擬（不實際刪除）」再按一次。' : '')
      + lostNote()
      // 關掉確認框時，載入不完整的提醒會被刪除進度蓋掉，結果裡要再說一次
      + (picked.partial ? picked.partial + '。' : '');
    if (!dirtyLists.has(pid)) return say(msg);
    // 隔一下再重新整理：新頁面的載入時間只準到 1 毫秒左右，緊接著重新整理的話，剛記下的「改過」會被新頁面當成載入之後才改的，
    // 變成還要使用者自己再重新整理一次（真的 Chrome 實測約四分之一會這樣）
    await new Promise((r) => setTimeout(r, 50));
    // 已經離開這份清單：不重新整理使用者現在看的頁面
    if (listId() !== pid || location.pathname !== '/playlist') return say(msg + '（已離開原本的清單，回去時請重新整理）');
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
  let outlined = listId();
  const sync = () => {
    bindAccount();
    sortedHead = null;
    // 離開過的清單再回來時，YouTube 可能只留舊的第一頁，接著載入一樣會跳過影片：失敗當時載入的部數不能再當準
    for (const pid of failedLists.keys()) if (location.pathname !== '/playlist' || pid !== listId()) failedLists.set(pid, 0);
    // 換到別份清單時 YouTube 會重用影片元件，上一份的紅框會留在不相干的影片上，看起來像是要刪它
    if (location.pathname === '/playlist' && listId() !== outlined) {
      outlined = listId();
      document.querySelectorAll(ITEM).forEach((e) => { e.style.outline = ''; });
    }
    // 執行中離開這份清單就停下（這一批送完就停）；同一份清單內換排序不算
    if (busy && leftRun()) halt();
    if (location.pathname === '/playlist') document.body.append(host);
    else host.remove();
  };
  document.addEventListener('yt-navigate-finish', sync);
  sync();
})();
