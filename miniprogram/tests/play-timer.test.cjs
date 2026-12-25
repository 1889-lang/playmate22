/**
 * 陪伴计时器 + 时长规则单测（纯逻辑，不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/play-timer.test.cjs
 *
 * 覆盖：0/1/59/60/61/89/90/149/150 秒、跨分钟、跨小时、跨自然日、
 *       开始时间缺失、结束时间缺失、非法时间戳、结束早于开始、跨账号、重复结束。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadModule(file, sandbox) {
  const mod = { exports: {} };
  const context = Object.assign({
    module: mod,
    exports: mod.exports,
    require: () => ({}),
    console,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
  }, sandbox || {});
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), context, { filename: path.basename(file) });
  return mod.exports;
}

const duration = loadModule(path.join(ROOT, 'utils/play-duration.js'));

/** 内存 storage + 可切换账号分区 */
function createTimerEnv(initialScope) {
  const store = new Map();
  const env = {
    scope: initialScope || 'u:user-a',
    wx: {
      getStorageSync: (key) => (store.has(key) ? store.get(key) : ''),
      setStorageSync: (key, value) => { store.set(key, value); },
      removeStorageSync: (key) => { store.delete(key); },
    },
    store,
  };
  env.timer = loadModule(path.join(ROOT, 'utils/play-timer.js'), {
    wx: env.wx,
    require: (p) => {
      if (String(p).indexOf('account-scope') >= 0) return { getScope: () => env.scope };
      return {};
    },
  });
  return env;
}

/* ---------------- 时长规则 ---------------- */

test('时长规则：0/1/59 秒都是「不足1分钟」，不产生完整分钟', () => {
  assert.equal(duration.minutesFromSeconds(0), 0);
  assert.equal(duration.minutesFromSeconds(1), 0);
  assert.equal(duration.minutesFromSeconds(59), 0);
  assert.equal(duration.formatDurationText(0), '不足1分钟');
});

test('时长规则：60/61/89/90 秒向下取整（90 秒 = 1 分钟，不是 2 分钟）', () => {
  assert.equal(duration.minutesFromSeconds(60), 1);
  assert.equal(duration.minutesFromSeconds(61), 1);
  assert.equal(duration.minutesFromSeconds(89), 1);
  assert.equal(duration.minutesFromSeconds(90), 1, '禁止 Math.round');
  assert.equal(duration.minutesFromSeconds(119), 1);
});

test('时长规则：149/150 秒 = 2 分钟，3000 秒 = 50 分钟', () => {
  assert.equal(duration.minutesFromSeconds(149), 2);
  assert.equal(duration.minutesFromSeconds(150), 2);
  assert.equal(duration.minutesFromSeconds(3000), 50);
});

test('时长规则：未知/非法一律 null，不补 1 分钟也不补 5 分钟', () => {
  [null, undefined, '', 'abc', -1, NaN, Infinity].forEach((value) => {
    assert.equal(duration.normalizeMinutes(value), null);
    assert.equal(duration.formatDurationText(value), '时长未记录');
  });
  assert.equal(duration.minutesFromSeconds(null), null);
  assert.equal(duration.minutesFromSeconds('abc'), null);
});

test('时长规则：汇总只累计有效分钟，未知单独计数', () => {
  const summary = duration.summarize([
    { durationMinutes: 5 },
    { durationMinutes: null },
    { durationMinutes: 0 },
    { durationMinutes: 7 },
    {},
  ]);
  assert.equal(summary.minutes, 12);
  assert.equal(summary.shortCount, 1);
  assert.equal(summary.unknownCount, 2);
  assert.equal(summary.totalCount, 5);
  assert.equal(duration.formatSummaryText(summary), '陪伴 12 分钟 · 2 条时长未记录');
});

test('时长规则：全部未知 → 时长未记录；只有短时 → 不足1分钟', () => {
  assert.equal(duration.formatSummaryText(duration.summarize([{}, { durationMinutes: null }])), '时长未记录');
  assert.equal(duration.formatSummaryText(duration.summarize([{ durationMinutes: 0 }])), '陪伴 不足1分钟');
});

/* ---------------- 计时器 ---------------- */

test('计时：59/60/90 秒的真实 elapsed 与规则一致', () => {
  const env = createTimerEnv();
  const base = 1_700_000_000_000;

  env.timer.start({ activityId: 'act-01', startedAt: base });
  const r59 = env.timer.finish(base + 59_000);
  assert.equal(r59.ok, true);
  assert.equal(r59.elapsedSeconds, 59);
  assert.equal(duration.minutesFromSeconds(r59.elapsedSeconds), 0);

  env.timer.start({ activityId: 'act-01', startedAt: base });
  const r60 = env.timer.finish(base + 60_000);
  assert.equal(duration.minutesFromSeconds(r60.elapsedSeconds), 1);

  env.timer.start({ activityId: 'act-01', startedAt: base });
  const r90 = env.timer.finish(base + 90_000);
  assert.equal(duration.minutesFromSeconds(r90.elapsedSeconds), 1);

  env.timer.start({ activityId: 'act-01', startedAt: base });
  const r149 = env.timer.finish(base + 149_000);
  assert.equal(duration.minutesFromSeconds(r149.elapsedSeconds), 2);
});

test('计时：跨分钟/跨小时/跨自然日都按毫秒差计算', () => {
  const env = createTimerEnv();
  // 23:59:30 → 次日 00:04:30 = 5 分钟
  const start = new Date(2026, 10, 18, 23, 59, 30).getTime();
  env.timer.start({ activityId: 'act-01', startedAt: start });
  const res = env.timer.finish(start + 5 * 60 * 1000);
  assert.equal(res.ok, true);
  assert.equal(res.elapsedSeconds, 300);
  assert.equal(duration.minutesFromSeconds(res.elapsedSeconds), 5);

  // 跨小时：70 分钟
  env.timer.start({ activityId: 'act-01', startedAt: start });
  const crossHour = env.timer.finish(start + 70 * 60 * 1000);
  assert.equal(duration.minutesFromSeconds(crossHour.elapsedSeconds), 70);
});

test('计时：结束时间缺省时按当前时间结算（不会报错）', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 5000 });
  const res = env.timer.finish();
  assert.equal(res.ok, true);
  assert.ok(res.elapsedSeconds >= 4, '至少 4 秒');
});

test('计时：开始时间缺失 → ok=false，不产生时长', () => {
  const env = createTimerEnv();
  const res = env.timer.finish(Date.now());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'missing');
});

test('计时：开始时间非法 → invalid-start，且不残留状态', () => {
  const env = createTimerEnv();
  env.wx.setStorageSync(env.timer.TIMER_KEY, { scope: 'u:user-a', startedAt: 'abc', activityId: 'act-01' });
  const res = env.timer.finish(Date.now());
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'invalid-start');
  assert.equal(env.store.has(env.timer.TIMER_KEY), false);
});

test('计时：结束时间早于开始（时钟回拨）→ 不产生负时长', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now + 60_000 }); // 起点在未来
  const res = env.timer.finish(now);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'clock-rollback');
});

test('计时：超过凭证有效期（2 小时）→ 失效，不产生超长时长', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 3 * 60 * 60 * 1000 });
  const res = env.timer.finish(now);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'expired');
});

test('计时：换账号后读不到上一个账号的计时', () => {
  const env = createTimerEnv('u:user-a');
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 60_000 });

  env.scope = 'u:user-b';
  assert.equal(env.timer.peek(now), null, 'B 不能恢复 A 的计时');
  const res = env.timer.finish(now);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'scope');
  // A 的计时仍在本地，未被 B 删除
  assert.ok(env.store.get(env.timer.TIMER_KEY));
});

test('计时：恢复计时（页面切走再回来）保留同一 startedAt', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 90_000 });

  const restored = env.timer.restore(now);
  assert.ok(restored);
  assert.equal(restored.startedAt, now - 90_000);
  assert.equal(restored.elapsedSeconds, 90);

  const res = env.timer.finish(now);
  assert.equal(res.ok, true);
  assert.equal(duration.minutesFromSeconds(res.elapsedSeconds), 1);
});

test('计时：重复结束只结算一次（幂等）', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 120_000 });

  const first = env.timer.finish(now);
  assert.equal(first.ok, true);
  const second = env.timer.finish(now);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'missing');
});

test('计时：凭证异步返回只补 sessionId，不改计时起点', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 30_000 });
  env.timer.attachSession('pms_new', 'act-01');

  const restored = env.timer.restore(now);
  assert.equal(restored.sessionId, 'pms_new');
  assert.equal(restored.startedAt, now - 30_000);
});

test('计时：不同活动的凭证不会挂到当前计时上', () => {
  const env = createTimerEnv();
  const now = Date.now();
  env.timer.start({ activityId: 'act-01', startedAt: now - 10_000 });
  env.timer.attachSession('pms_other', 'act-02');

  const restored = env.timer.restore(now);
  assert.equal(restored.sessionId, '');
});
