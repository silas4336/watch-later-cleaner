// 在 document_start 就執行：記下這一頁登入的帳號，讓早就開著的分頁知道有沒有換過。
// content.js 要等頁面載入完才執行，常要好幾秒；換了帳號的新頁如果那時才留記號，舊分頁這段時間會照送刪除。
// 所以一開始先記「載入中」，讀得到帳號就馬上改成帳號；content.js 載入後再記一次（讀不到也要記）。
(() => {
  if (window.__wlAccount) return;
  const KEY = 'wlCleaner:account';
  // 代號是「使用者||」，切換到品牌帳號時是「頻道||使用者」。結尾的 || 有時沒有，去掉再比，免得同一個帳號被當成換過
  const tidy = (id) => (typeof id === 'string' && /[^|\s]/.test(id) ? id.trim().replace(/\|+$/, '') : null);
  // 沒登入、或 YouTube 改了欄位名稱時是 null
  const account = () => tidy(window.ytcfg?.get?.('DATASYNC_ID'));
  const readMark = () => {
    const raw = localStorage.getItem(KEY);
    try {
      const m = JSON.parse(raw);
      return typeof m === 'object' ? m : null;
    } catch (e) {
      console.warn('[WL cleaner] 看不懂帳號記號', raw, e);
      return null;
    }
  };
  // 這一頁是什麼時候向 YouTube 要的，帳號以那時為準。不看腳本執行的先後：換帳號前就開始載入的頁面可能比較慢，
  // 會把新帳號的記號蓋回舊的。也不用開始導覽的時間：換帳號會先經過幾次轉址，requestStart 是最後那次請求
  const nav = performance.getEntriesByType('navigation')[0];
  const servedAt = Date.now() - performance.now() + (nav?.requestStart || nav?.fetchStart || 0);
  // 讀不到帳號也要記（id 是 null）：可能就是換了帳號，早就開著的分頁不能當成沒換
  const claim = (id, loading) => {
    try {
      const at = readMark()?.at;
      // 比現在還晚的是時鐘被往回調過，不算，否則怎麼重新整理都不能用
      if (at > servedAt && at <= Date.now()) return;
      localStorage.setItem(KEY, JSON.stringify({ id, at: servedAt, loading }));
    } catch (e) {
      console.warn('[WL cleaner] 無法通知其他分頁目前的帳號', e);
      // 空間滿了寫不進去時還刪得掉：拿掉舊記號，早就開著的分頁才不會以為帳號沒換
      try { localStorage.removeItem(KEY); } catch (e2) { console.warn('[WL cleaner] 也拿不掉舊的帳號記號', e2); }
    }
  };
  window.__wlAccount = { account, tidy, readMark, claim };

  claim(null, true);
  // ytcfg 在 HTML 前段的 script 裡，解析到就讀得到，不必等整頁載入完
  const mo = new MutationObserver(() => {
    const id = account();
    if (!id) return;
    mo.disconnect();
    claim(id);
  });
  mo.observe(document, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => mo.disconnect());
})();
