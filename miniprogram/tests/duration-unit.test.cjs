/**
 * 陪伴时长单位口径测试
 *
 * 背景：成长足迹列表曾出现「陪伴 100 分钟 / 277 分钟」（实际不足 1 分钟），
 * 原因是历史版本把「凭证创建到结束」的间隔当分钟写入。本文件锁定三层口径：
 *   1. 秒 → 分钟换算（向下取整，<60 秒为短时体验）
 *   2. 单条记录读取的唯一出口 resolveMinutes（秒优先，历史异常值按秒兜底）
 *   3. 列表聚合 summarize 与弹窗文案 formatDurationText 完全一致
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadPlayDuration() {
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, 'utils/play-duration.js'), 'utf8'),
    { module: mod, exports: mod.exports, require: () => ({}), console, Number, Math, Array, Object },
    { filename: 'play-duration.js' }
  );
  return mod.exports;
}

const D = loadPlayDuration();

test('秒 → 分钟：向下取整，边界逐个锁定', () => {
  assert.equal(D.minutesFromSeconds(0), 0);
  assert.equal(D.minutesFromSeconds(1), 0);
  assert.equal(D.minutesFromSeconds(59), 0);
  assert.equal(D.minutesFromSeconds(60), 1);
  assert.equal(D.minutesFromSeconds(61), 1);
  assert.equal(D.minutesFromSeconds(89), 1);
  assert.equal(D.minutesFromSeconds(90), 1, '90 秒 = 1 分钟（禁止四舍五入）');
  assert.equal(D.minutesFromSeconds(149), 2);
  assert.equal(D.minutesFromSeconds(150), 2);
  assert.equal(D.minutesFromSeconds(3600), 60);
  assert.equal(D.minutesFromSeconds(null), null);
  assert.equal(D.minutesFromSeconds('abc'), null);
  assert.equal(D.minutesFromSeconds(-5), null);
});

test('resolveMinutes：有秒数时以秒为准，忽略可能失真的分钟数', () => {
  assert.equal(D.resolveMinutes({ durationSeconds: 30, durationMinutes: 100 }), 0);
  assert.equal(D.resolveMinutes({ durationSeconds: 90, durationMinutes: 100 }), 1);
  assert.equal(D.resolveMinutes({ durationSeconds: 277, durationMinutes: 277 }), 4);
  assert.equal(D.resolveMinutes({ durationSeconds: 0, durationMinutes: 5 }), 0);
});

test('resolveMinutes：历史异常值（秒被写成分钟）展示兜底', () => {
  assert.equal(D.resolveMinutes({ durationMinutes: 100 }), 1, '100 分钟 → 按秒换算 1 分钟');
  assert.equal(D.resolveMinutes({ durationMinutes: 277 }), 4, '277 分钟 → 按秒换算 4 分钟');
  assert.equal(D.resolveMinutes({ durationMinutes: 91 }), 1);
});

test('resolveMinutes：正常分钟值与未知值不被改写', () => {
  assert.equal(D.resolveMinutes({ durationMinutes: 1 }), 1);
  assert.equal(D.resolveMinutes({ durationMinutes: 8 }), 8);
  assert.equal(D.resolveMinutes({ durationMinutes: 90 }), 90, '不超过 90 分钟视为可信，不做换算');
  assert.equal(D.resolveMinutes({ durationMinutes: null }), null);
  assert.equal(D.resolveMinutes({}), null);
  assert.equal(D.resolveMinutes(null), null);
  assert.equal(D.resolveMinutes({ durationMinutes: -1 }), null);
  assert.equal(D.resolveMinutes({ durationMinutes: 'x' }), null);
});

test('列表聚合：异常历史值不再放大总时长', () => {
  const summary = D.summarize([
    { durationMinutes: 100 },          // 历史异常 → 1
    { durationMinutes: 277 },          // 历史异常 → 4
    { durationSeconds: 90 },           // 正常 → 1
    { durationMinutes: 0 },             // 短时
    { durationMinutes: null },          // 未知
  ]);
  assert.equal(summary.minutes, 6, '1 + 4 + 1');
  assert.equal(summary.shortCount, 1);
  assert.equal(summary.unknownCount, 1);
  assert.equal(summary.totalCount, 5);
  assert.equal(D.formatSummaryText(summary), '陪伴 6 分钟 · 1 条时长未记录');
});

test('弹窗文案与列表聚合口径一致', () => {
  // 同一条记录：弹窗单个文案 = 1 分钟；列表聚合也只加 1 分钟
  const record = { durationMinutes: 100 };
  assert.equal(D.formatDurationText(D.resolveMinutes(record)), '1 分钟');
  assert.equal(D.summarize([record]).minutes, 1);
  assert.equal(D.formatDurationText(D.resolveMinutes({ durationMinutes: 0 })), '不足1分钟');
  assert.equal(D.formatDurationText(D.resolveMinutes({})), '时长未记录');
});
