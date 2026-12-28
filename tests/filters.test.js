// 篩選邏輯的單元測試：在專案根目錄執行 node --test（Node 22 會把 node --test tests/ 的資料夾當成模組而失敗）
// content.js 是整包 IIFE、要在 YouTube 頁面執行，這裡只取出「每部影片的欄位」到「面板」之間的純函式來測。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const start = src.indexOf('// ---- 每部影片的欄位');
const end = src.indexOf('// ---- 面板');
assert.ok(start > 0 && end > start, 'content.js 的區段標記不見了，請同步更新測試');
const { info, matches, parseFilters, runSettings, csvCell, backoff } = vm.runInNewContext(
  src.slice(start, end) + '\n({ info, matches, parseFilters, runSettings, csvCell, backoff });');
// vm 裡建立的物件原型和這邊不同，deepEqual 前先轉成一般物件
const plain = (o) => JSON.parse(JSON.stringify(o));

const video = (o = {}) => ({
  title: { simpleText: o.title ?? 'Some video' },
  shortBylineText: { runs: [{ text: o.channel ?? 'Channel' }] },
  lengthSeconds: o.lengthSeconds,
  videoInfo: { runs: [{ text: o.age ?? '' }] },
  thumbnailOverlays: o.watched == null ? [] : [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: o.watched } }],
  isPlayable: o.isPlayable,
});
const F = (o = {}) => ({ watch: 'any', kw: [], nokw: [], ...o });

test('ageDays 解析繁中、簡中、英文、日文', () => {
  const cases = [
    ['1,234 次觀看 • 3 年前', 3 * 365],
    ['2 個月前', 60],
    ['5 天前', 5],
    ['1 週前', 7],
    ['3 小時前', 3 / 24],
    ['10 分鐘前', 10 / 1440],
    ['30 秒前', 30 / 86400],
    ['3 个月前', 90],
    ['2 周前', 14],
    ['5 分钟前', 5 / 1440],
    ['1,024 views • 2 years ago', 730],
    ['Streamed 3 weeks ago', 21],
    ['1 Month Ago', 30],
    ['45 seconds ago', 45 / 86400],
    ['3日前', 3],
    ['1 週間前', 7],
    ['2 か月前', 60],
    ['2 ヶ月前', 60],
    ['5 時間前', 5 / 24],
    ['15 分前', 15 / 1440],
  ];
  for (const [text, days] of cases) {
    const got = info(video({ age: text })).ageDays;
    assert.ok(got != null && Math.abs(got - days) < 1e-9, `${text} => ${got}，應為 ${days}`);
  }
});

test('認不得的發布時間是 null，「發布超過 N 天」不會選中', () => {
  const v = info(video({ age: 'Premieres tomorrow' }));
  assert.equal(v.ageDays, null);
  assert.equal(matches(v, 0, 1, F({ age: 1 })), false);
});

test('發布超過 N 天', () => {
  assert.equal(matches(info(video({ age: '2 年前' })), 0, 1, F({ age: 365 })), true);
  assert.equal(matches(info(video({ age: '3 天前' })), 0, 1, F({ age: 365 })), false);
});

test('沒有長度（直播、首播）不被「長度小於」選中，也不被「長度大於」選中', () => {
  const live = info(video({}));
  assert.equal(live.seconds, null);
  assert.equal(matches(live, 0, 1, F({ shorter: 5 })), false);
  assert.equal(matches(live, 0, 1, F({ longer: 5 })), false);
  assert.equal(matches(info(video({ lengthSeconds: '120' })), 0, 1, F({ shorter: 5 })), true);
  assert.equal(matches(info(video({ lengthSeconds: '600' })), 0, 1, F({ shorter: 5 })), false);
  assert.equal(matches(info(video({ lengthSeconds: '600' })), 0, 1, F({ longer: 5 })), true);
});

test('最舊 N 部、保留最新 N 部依位置判斷', () => {
  const v = info(video({}));
  assert.equal(matches(v, 1, 10, F({ oldest: 2 })), true);
  assert.equal(matches(v, 2, 10, F({ oldest: 2 })), false);
  assert.equal(matches(v, 6, 10, F({ keep: 3 })), true);
  assert.equal(matches(v, 7, 10, F({ keep: 3 })), false);
});

test('觀看狀態', () => {
  const unseen = info(video({}));
  const half = info(video({ watched: 50 }));
  const done = info(video({ watched: 95 }));
  assert.deepEqual([unseen, half, done].map((v) => matches(v, 0, 1, F({ watch: 'seen' }))), [false, true, true]);
  assert.deepEqual([unseen, half, done].map((v) => matches(v, 0, 1, F({ watch: 'done' }))), [false, false, true]);
  assert.deepEqual([unseen, half, done].map((v) => matches(v, 0, 1, F({ watch: 'unseen' }))), [true, false, false]);
});

test('關鍵字含與排除（標題或頻道，不分大小寫）', () => {
  const v = info(video({ title: 'Live Concert 2024', channel: 'MusicCh' }));
  assert.equal(matches(v, 0, 1, F({ kw: ['concert'] })), true);
  assert.equal(matches(v, 0, 1, F({ kw: ['musicch'] })), true);
  assert.equal(matches(v, 0, 1, F({ kw: ['podcast'] })), false);
  assert.equal(matches(v, 0, 1, F({ kw: ['concert'], nokw: ['2024'] })), false);
});

test('只選無法播放的影片', () => {
  assert.equal(matches(info(video({ isPlayable: false })), 0, 1, F({ unplayable: true })), true);
  assert.equal(matches(info(video({})), 0, 1, F({ unplayable: true })), false);
});

test('面板輸入：留白是不限，數字照填，關鍵字用半形或全形逗號分隔', () => {
  const f = parseFilters({ oldest: '', keep: ' ', watch: 'seen', age: '30', shorter: '1.5', longer: '0',
    kw: 'Live, 演唱會，ASMR ,', nokw: '', unplayable: false });
  assert.deepEqual(plain(f), { oldest: 0, keep: 0, watch: 'seen', age: 30, shorter: 1.5, longer: 0,
    kw: ['live', '演唱會', 'asmr'], nokw: [], unplayable: false });
  assert.equal(parseFilters({}).watch, 'any');
});

test('面板輸入：負數、小數筆數、打錯的字會擋下並指出欄位（以前「保留最新 -5 部」會全選）', () => {
  const bad = [
    [{ keep: '-5' }, /「保留最新 N 部」要填 0 以上的整數/],
    [{ oldest: '2.5' }, /「刪除最舊 N 部」要填 0 以上的整數/],
    [{ age: '-1' }, /「發布超過 N 天」要填 0 以上的數字/],
    [{ longer: '-1' }, /「長度大於 N 分鐘」/],
    [{ shorter: 'NaN' }, /「長度小於 N 分鐘」/],
    [{ age: 'Infinity' }, /「發布超過 N 天」/],
    [{ watch: 'constructor' }, /「觀看狀態」的選項不正確/],
  ];
  for (const [input, msg] of bad) assert.throws(() => parseFilters(input), msg, JSON.stringify(input));
});

test('每批筆數與間隔：留白用預設、0 部當預設、上限 200，負數或小數擋下（以前 0.5 部會無限迴圈）', () => {
  assert.deepEqual(plain(runSettings({ size: '', gap: '' })), { size: 100, gapMs: 3000 });
  assert.deepEqual(plain(runSettings({ size: '0', gap: '0' })), { size: 100, gapMs: 0 });
  assert.deepEqual(plain(runSettings({ size: '500', gap: '1.5' })), { size: 200, gapMs: 1500 });
  for (const size of ['0.5', '-5', 'NaN']) assert.throws(() => runSettings({ size, gap: '' }), /「每批刪幾部」/, size);
  assert.throws(() => runSettings({ size: '', gap: '-1' }), /「每批間隔（秒）」/);
});

test('CSV 儲存格：公式開頭補單引號、雙引號加倍、沒有值留白', () => {
  assert.equal(csvCell('=HYPERLINK("http://evil.example","x")'), `"'=HYPERLINK(""http://evil.example"",""x"")"`);
  for (const s of ['+1', '-1+2', '@SUM(A1)', String.fromCharCode(9) + 'x', String.fromCharCode(13) + 'x']) {
    assert.equal(csvCell(s), `"'${s}"`, JSON.stringify(s));
  }
  assert.equal(csvCell('Normal title = ok'), '"Normal title = ok"');
  assert.equal(csvCell(120), '"120"');
  assert.equal(csvCell(null), '""');
});

test('失敗退避：間隔加倍、至少 5 秒，超過 5 分鐘放棄', () => {
  assert.equal(backoff(0), 5000);
  assert.equal(backoff(3000), 6000);
  assert.equal(backoff(150000), 300000);
  assert.equal(backoff(150001), null);
  // 從預設 3 秒一路失敗：6、12、24、48、96、192 秒後放棄，總共重試 6 次
  let d = 3000, tries = 0;
  while ((d = backoff(d)) !== null) tries++;
  assert.equal(tries, 6);
});

test('觀看百分比、長度 0 秒與多段標題', () => {
  const v = info({ title: { runs: [{ text: 'Part ' }, { text: 'One' }] }, lengthSeconds: '0',
    thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: {} }, { thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: 40 } }] });
  assert.equal(v.title, 'Part One');
  assert.equal(v.channel, '');
  assert.equal(v.seconds, null);
  assert.equal(v.watched, 40);
  assert.equal(v.ageDays, null);
});

test('觀看次數裡的數字不會被當成發布時間', () => {
  assert.equal(info(video({ age: '1,234 次觀看' })).ageDays, null);
  assert.equal(info(video({ age: '12K views' })).ageDays, null);
});

test('多個條件同時成立才選中（AND）', () => {
  const v = info(video({ title: 'Old talk', lengthSeconds: '3600', age: '3 年前', watched: 100 }));
  assert.equal(matches(v, 0, 5, F({ watch: 'done', age: 365, longer: 30, kw: ['talk'] })), true);
  assert.equal(matches(v, 0, 5, F({ watch: 'done', age: 365, longer: 90, kw: ['talk'] })), false);
  assert.equal(matches(v, 4, 5, F({ watch: 'done', keep: 1 })), false);
});

test('R3：關鍵字全半形、大小寫、全形空白與頓號分隔都能對到', () => {
  const f = parseFilters({ watch: 'any', kw: '　ＡＢＣ、ｍｖ　，Live ', nokw: '' });
  assert.deepEqual(plain(f.kw), ['abc', 'mv', 'live']);
  assert.equal(matches(info(video({ title: 'abc 新曲' })), 0, 1, F({ kw: f.kw })), true);
  assert.equal(matches(info(video({ title: 'ＡＢＣ　ＭＶ' })), 0, 1, F({ kw: ['abc'] })), true);
  assert.equal(matches(info(video({ title: 'ｶﾀｶﾅ 動画' })), 0, 1, F({ kw: parseFilters({ watch: 'any', kw: 'カタカナ' }).kw })), true);
});

test('R3：排除關鍵字也做全半形正規化；正則特殊字元當一般文字', () => {
  const nokw = parseFilters({ watch: 'any', nokw: 'ＬＩＶＥ' }).nokw;
  assert.equal(matches(info(video({ title: 'Live 直播' })), 0, 1, F({ nokw })), false);
  const kw = parseFilters({ watch: 'any', kw: 'c++, (a|b), .*' }).kw;
  assert.deepEqual(plain(kw), ['c++', '(a|b)', '.*']);
  assert.equal(matches(info(video({ title: 'Learn C++ fast' })), 0, 1, F({ kw })), true);
  assert.equal(matches(info(video({ title: 'nothing here' })), 0, 1, F({ kw })), false);
});

test('R3：認不得的語系（韓文）發布時間是 null，「發布超過 N 天」不會誤選', () => {
  const v = info(video({ age: '조회수 1천회 • 3년 전' }));
  assert.equal(v.ageDays, null);
  assert.equal(matches(v, 0, 1, F({ age: 1 })), false);
});

test('排除關鍵字：標題夾零寬字元、軟連字號、異體選擇符或連續空白時仍要保護到', () => {
  const nokw = (kw, title) => matches(info(video({ title })), 0, 1, parseFilters({ nokw: kw, oldest: '1' }));
  for (const [kw, title] of [
    ['貓咪', '貓\u200b咪日常'],
    ['tutorial', 'Tu\u00adtorial 1'],
    ['教學', '\u2068教\u2060學\u2069'],
    ['❤\ufe0f', '我 ❤ 你'],
    ['foo bar', 'foo \u00a0bar'],
    ['貓\u200b咪', '貓咪'],
  ]) assert.equal(nokw(kw, title), false, JSON.stringify(title));
  assert.equal(nokw('貓咪', '狗狗'), true);
  // 只有看不見的字元等於留白
  assert.deepEqual(plain(parseFilters({ kw: '\u200b,\u2060' }).kw), []);
});

test('關鍵字分別比對標題與頻道，不會跨欄位誤中', () => {
  const v = info(video({ title: 'Learn Python', channel: 'Tips Daily' }));
  assert.equal(matches(v, 0, 1, F({ kw: ['python tips'] })), false);
  assert.equal(matches(v, 0, 1, F({ nokw: ['python tips'] })), true);
  assert.equal(matches(v, 0, 1, F({ kw: ['learn python'] })), true);
  assert.equal(matches(v, 0, 1, F({ kw: ['tips daily'] })), true);
  assert.equal(matches(v, 0, 1, F({ nokw: ['tips daily'] })), false);
});

test('每批間隔上限 3600 秒，避免 setTimeout 溢位成 0 秒連發', () => {
  assert.deepEqual(plain(runSettings({ size: '', gap: '3600' })), { size: 100, gapMs: 3600000 });
  for (const gap of ['3600.5', '2147484', '1e9']) assert.throws(() => runSettings({ size: '', gap }), /「每批間隔（秒）」最多 3600 秒/, gap);
});

test('觀看進度的邊界：有觀看標記但進度是 0%、或只有「已觀看」字樣，不能當成沒看過', () => {
  const resume = (percentDurationWatched) => ({ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched } });
  const label = { thumbnailOverlayPlaybackStatusRenderer: { texts: [{ simpleText: '已觀看' }] } };
  const time = { thumbnailOverlayTimeStatusRenderer: { style: 'LIVE' } };
  // [標記, 有看過, 看完, 沒看過]
  const cases = [
    [[], false, false, true],
    [[time], false, false, true],
    [[time, resume(0)], false, false, false],
    [[time, label], false, false, false],
    [[resume(undefined)], false, false, false],
    [[resume(1)], true, false, false],
    [[resume(89)], true, false, false],
    [[resume(90)], true, true, false],
    [[label, resume(100)], true, true, false],
    [undefined, false, false, false],
  ];
  for (const [thumbnailOverlays, ...want] of cases) {
    const v = info({ ...video(), thumbnailOverlays });
    const got = ['seen', 'done', 'unseen'].map((watch) => matches(v, 0, 1, F({ watch })));
    assert.deepEqual(got, want, JSON.stringify(thumbnailOverlays));
  }
});

test('還沒開始的首播、直播：不算「無法播放的影片」；私人影片照常選中', () => {
  const upcoming = info({ ...video({ isPlayable: false }), upcomingEventData: { startTime: '1798000000' } });
  assert.equal(matches(upcoming, 0, 1, F({ unplayable: true })), false);
  // 私人影片：沒有頻道、長度、觀看標記
  const hidden = info({ title: { simpleText: '[私人影片]' }, isPlayable: false });
  assert.equal(matches(hidden, 0, 1, F({ unplayable: true })), true);
  for (const f of [{ watch: 'seen' }, { watch: 'done' }, { watch: 'unseen' }, { age: 1 }, { shorter: 5 }, { longer: 5 }]) {
    assert.equal(matches(hidden, 0, 1, F(f)), false, JSON.stringify(f));
  }
});

test('排除關鍵字：標題用彎引號、別種橫線、波浪號或間隔號時仍要保護到', () => {
  const picked = (f, title) => matches(info(video({ title })), 0, 1, parseFilters({ oldest: '1', ...f }));
  for (const [kw, title] of [
    ["don't", 'Don\u2019t Stop Me Now'],
    ["let\u2019s play", "Let's Play EP1"],
    ['"live"', '\u201cLive\u201d at Tokyo'],
    ['lo-fi', 'Lo\u2013fi beats'],
    ['lo-fi', 'Lo\u2011fi beats'],
    ['第1話～第3話', '第1話\u301c第3話'],
    ['哈利\u2027波特', '哈利\u30fb波特'],
    ['哈利\u00b7波特', '哈利\uff65波特'],
  ]) {
    assert.equal(picked({ nokw: kw }, title), false, `排除 ${kw}：${title}`);
    assert.equal(picked({ kw }, title), true, `含 ${kw}：${title}`);
  }
  // 沒有標點的寫法是不同的字，不混在一起；日文長音不是橫線
  assert.equal(picked({ kw: 'dont' }, 'Don\u2019t'), false);
  assert.equal(picked({ kw: 'ス-パ-' }, 'スーパー'), false);
});

test('錯誤帶著欄位 ID，面板才能標出是哪一格', () => {
  const field = (fn) => { try { fn(); } catch (e) { return e.field; } return null; };
  assert.equal(field(() => parseFilters({ keep: '-5' })), 'keep');
  assert.equal(field(() => parseFilters({ age: 'x' })), 'age');
  assert.equal(field(() => parseFilters({ watch: 'nope' })), 'watch');
  assert.equal(field(() => parseFilters({ oldest: '0' })), 'oldest');
  assert.equal(field(() => runSettings({ size: '0.5', gap: '' })), 'size');
  assert.equal(field(() => runSettings({ size: '', gap: '-1' })), 'gap');
  assert.equal(field(() => runSettings({ size: '', gap: '3601' })), 'gap');
});
