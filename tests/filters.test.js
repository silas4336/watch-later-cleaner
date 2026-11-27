// 篩選邏輯的單元測試：node --test tests/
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
const { info, matches } = vm.runInNewContext(src.slice(start, end) + '\n({ info, matches });');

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
