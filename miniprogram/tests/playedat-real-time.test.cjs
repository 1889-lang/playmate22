/**
 * 打卡时间：真实完成时刻测试（固定时间，纯本地，不访问网络/生产）
 *
 * 运行：node --test miniprogram/tests/playedat-real-time.test.cjs
 *
 * 用固定 Date 加载真实 records-api.js，覆盖早晨/中午/深夜完成、UTC 跨天、
 * 历史记录保留原时间、date-only 旧记录兼容、非法时间兜底与重试幂等。
 */
process.env.TZ = 'Asia/Shanghai';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const RealDate = Date;

let NOW = Date.parse('2026-11-19T01:00:00.000Z'); // 北京时间 09:00
class FakeDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(NOW);
    else super(...args);
  }
  static now() {
    return NOW;
  }
}

function loadRecordsApi(stubs) {
  const options = stubs || {};
  const mod = { exports: {} };
  const requests = [];
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (p) => {
      const s = String(p);
      if (s.indexOf('config/env') >= 0) return { API_PREFIX: '/api/public' };
      if (s.indexOf('user-request') >= 0) {
        return {
          userRequest: (req) => {
            requests.push(req);
            return options.userRequest
              ? options.userRequest(req)
              : Promise.resolve({ ok: false, data: null, error: { type: 'disabled' } });
          },
        };
      }
      if (s.indexOf('asset-url') >= 0) return { resolveAssetUrl: (x) => x };
      if (s.indexOf('account-scope') >= 0) {
        return { getScope: () => 'u:tester', toScope: (x) => 'u:' + x, isGuestScope: (v) => v === 'guest' };
      }
      if (s.indexOf('auth') >= 0) {
        return { getSession: () => ({ loggedIn: options.loggedIn !== false }) };
      }
      return {};
    },
    console,
    Date: FakeDate,
    Math,
    Number,
    String,
    Object,
    Array,
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, 'utils/records-api.js'), 'utf8'),
    sandbox,
    { filename: 'records-api.js' },
  );
  return { api: mod.exports, requests };
}

function recordAt(iso, date) {
  return {
    id: 'footprint_test_1',
    activityId: 'A001',
    activityTitle: '测试活动',
    date,
    timestamp: Date.parse(iso),
    durationSeconds: 300,
  };
}

test('北京时间 08:18 完成：提交时间等于真实完成时刻，不晚于完成时间', () => {
  NOW = Date.parse('2026-11-19T01:10:00.000Z'); // 当前 09:10，晚于完成时刻
  const { api } = loadRecordsApi();
  const completeIso = '2026-11-19T00:18:00.000Z';
  const payload = api.toServerPayload(recordAt(completeIso, '2026-11-19'));

  assert.equal(payload.playedAt, completeIso);
  assert.notEqual(payload.playedAt, '2026-11-19T04:00:00.000Z', '不得固定到中午 12:00');
  assert.ok(Date.parse(payload.playedAt) <= Date.parse(completeIso), '不得晚于实际完成时间');
  const local = api.fromServerRecord({ playedAt: payload.playedAt });
  assert.equal(local.date, '2026-11-19', '本地展示日期与提交时间一致');
  assert.equal(local.timestamp, Date.parse(completeIso), '本地真实时间戳未被改写');
});

test('北京时间 12:00 完成：保持真实时刻（与旧固定值同值但来源不同）', () => {
  NOW = Date.parse('2026-11-19T05:00:00.000Z'); // 当前 13:00
  const { api } = loadRecordsApi();
  const completeIso = '2026-11-19T04:00:00.000Z';
  const payload = api.toServerPayload(recordAt(completeIso, '2026-11-19'));
  assert.equal(payload.playedAt, completeIso);
  assert.equal(api.fromServerRecord({ playedAt: payload.playedAt }).date, '2026-11-19');
});

test('北京时间 23:50 完成：深夜时刻与本地日期都正确', () => {
  NOW = Date.parse('2026-11-19T16:00:00.000Z'); // 次日 00:00
  const { api } = loadRecordsApi();
  const completeIso = '2026-11-19T15:50:00.000Z';
  const payload = api.toServerPayload(recordAt(completeIso, '2026-11-19'));
  assert.equal(payload.playedAt, completeIso);
  assert.equal(api.fromServerRecord({ playedAt: payload.playedAt }).date, '2026-11-19');
});

test('北京时间 00:10 完成：UTC 仍是前一天，但本地日期正确（跨天不偏移）', () => {
  NOW = Date.parse('2026-11-19T16:20:00.000Z'); // 次日 00:20
  const { api } = loadRecordsApi();
  const completeIso = '2026-11-19T16:10:00.000Z';
  const payload = api.toServerPayload(recordAt(completeIso, '2026-11-20'));
  assert.equal(payload.playedAt, completeIso);
  assert.equal(api.fromServerRecord({ playedAt: payload.playedAt }).date, '2026-11-20');
});

test('历史记录重复提交：始终保留原完成时间与幂等键', () => {
  const oldIso = '2026-11-11T02:00:00.000Z';
  const rec = Object.assign(recordAt(oldIso, '2026-11-11'), { id: 'footprint_old_1' });
  const { api } = loadRecordsApi();

  NOW = Date.parse('2026-11-19T01:00:00.000Z');
  const first = api.toServerPayload(rec);
  NOW = Date.parse('2026-11-21T01:00:00.000Z');
  const second = api.toServerPayload(rec);

  assert.equal(first.playedAt, oldIso);
  assert.equal(second.playedAt, oldIso, '重试不会改成当前时间');
  assert.equal(first.legacyId, 'footprint_old_1');
  assert.equal(second.legacyId, first.legacyId, '幂等键不变，不会产生重复记录');
});

test('只有 date 的旧记录：取当地 00:00，保留原日期且不会写成未来时间', () => {
  NOW = Date.parse('2026-11-19T00:18:00.000Z'); // 北京时间 08:18
  const { api } = loadRecordsApi();
  const payload = api.toServerPayload({ activityTitle: '旧记录', date: '2026-11-19' });

  assert.equal(payload.playedAt, '2026-11-18T16:00:00.000Z', '当地 00:00 = UTC 前一日 16:00');
  assert.ok(Date.parse(payload.playedAt) <= NOW, '兼容值不得晚于当前时间');
  assert.equal(api.fromServerRecord({ playedAt: payload.playedAt }).date, '2026-11-19');
});

test('时间字段缺失或非法：才使用当前时间兜底', () => {
  const fallbackIso = '2026-11-19T01:00:00.000Z';
  NOW = Date.parse(fallbackIso);
  const { api } = loadRecordsApi();

  assert.equal(api.toServerPayload({ activityTitle: '无时间' }).playedAt, fallbackIso);
  assert.equal(
    api.toServerPayload({ activityTitle: '非法时间', timestamp: 'bad', date: '2026-02-30' }).playedAt,
    fallbackIso,
    '非法 timestamp 与会被 JS 滚动的非法 date 都不能被采用',
  );
  assert.equal(
    api.toServerPayload({ activityTitle: '零值', timestamp: 0, date: null }).playedAt,
    fallbackIso,
  );
});

test('重试提交：两次请求使用同一完成时间与同一幂等键', async () => {
  const completeIso = '2026-11-19T00:18:00.000Z';
  const rec = recordAt(completeIso, '2026-11-19');
  const { api, requests } = loadRecordsApi({
    loggedIn: true,
    userRequest: () => Promise.resolve({ ok: true, data: {} }),
  });

  NOW = Date.parse('2026-11-19T01:00:00.000Z');
  await api.createRecord(rec);
  NOW = Date.parse('2026-11-19T02:00:00.000Z');
  await api.createRecord(rec);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].data.playedAt, completeIso);
  assert.equal(requests[1].data.playedAt, completeIso, '重试不改变原记录时间');
  assert.equal(requests[1].data.legacyId, requests[0].data.legacyId, '幂等键不变');
});
