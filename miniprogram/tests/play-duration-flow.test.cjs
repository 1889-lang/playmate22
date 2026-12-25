/**
 * 记录陪玩 → 成长足迹 全链路回归（首页 / 互动宝库 / 拍立得 / 日历）
 *
 * 运行：node --test miniprogram/tests/play-duration-flow.test.cjs
 *
 * 覆盖：
 *   - 打开详情只浏览玩法，不计时、不申请凭证、不产生记录
 *   - 「记录这次陪玩」直接进入拍立得草稿；不保存直接关闭不落库、保存只落一次
 *   - 首页与宝库同口径；时长字段留空，不出现假数字
 *   - 日历仍可正常查看历史足迹
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadUtil(rel) {
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, rel), 'utf8'),
    { module: mod, exports: mod.exports, require: () => ({}), console, Date, Math, Number, String, Object, Array },
    { filename: path.basename(rel) }
  );
  return mod.exports;
}

const playDuration = loadUtil('utils/play-duration.js');

/** 可编程的计时器替身：只关心页面如何使用计时结果 */
function createFakeTimer() {
  const state = { started: [], finishResult: { ok: false, reason: 'missing' }, cleared: 0, attached: [] };
  return {
    state,
    start: (options) => { state.started.push(options || {}); return options || {}; },
    attachSession: (sid, aid) => { state.attached.push([sid, aid]); },
    finish: () => state.finishResult,
    clear: () => { state.cleared += 1; },
    peek: () => null,
    restore: () => null,
  };
}

function createPageEnv(rel, opts) {
  const options = opts || {};
  const calls = { createActivitySession: [], createRecord: 0, commits: 0, toasts: [] };
  const timer = options.timer || createFakeTimer();

  const wx = {
    getStorageSync: () => '',
    setStorageSync: () => {},
    removeStorageSync: () => {},
    showToast: (args) => calls.toasts.push(args && args.title),
    showModal: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    switchTab: () => {},
    navigateTo: () => {},
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
  };

  const api = {
    createActivitySession: (activityId, o) => {
      calls.createActivitySession.push([activityId, o]);
      return Promise.resolve({ ok: true, data: { sessionId: 'pms_new' } });
    },
    fetchActivityDetail: () => Promise.resolve({ ok: false, error: { type: 'network' } }),
  };

  let def = null;
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('play-timer') >= 0) return timer;
      if (s.indexOf('play-duration') >= 0) return playDuration;
      if (s.indexOf('records-api') >= 0) return api;
      if (s.indexOf('pay-api') >= 0) return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      if (s.indexOf('auth') >= 0) return { getSession: () => null };
      if (s.indexOf('data/themes') >= 0) return { THEMES: [], THEME_RELATIONS: {} };
      if (s.indexOf('vip-modal-page') >= 0) {
        return { open() {}, close() {}, hideTabBar() {}, showTabBar() {}, forceCloseOnPageHide() {} };
      }
      if (s.indexOf('activity-cover') >= 0) return { resolveCoverUrl: () => '' };
      if (s.indexOf('commit-footprint') >= 0) {
        return { commitFootprint: () => { calls.commits += 1; return Promise.resolve({ local: 'ok', cloud: 'skipped' }); } };
      }
      return {
        getLocalApprovedActivities: () => [],
        getCachedActivities: () => null,
        fetchApprovedActivities: () => Promise.resolve({ ok: false }),
        fetchActivityDetail: () => Promise.resolve({ ok: false, error: { type: 'network' } }),
        fetchThemes: () => Promise.resolve({ ok: false }),
        fetchThemeActivities: () => Promise.resolve({ ok: false }),
        findLocalById: () => null,
        mergeActivityDetail: (x) => x,
        fetchMembershipStatus: () => Promise.resolve({ ok: false }),
        fetchBaby: () => Promise.resolve({ ok: false }),
        // 建档门槛：测试默认视为已建档，避免拦截 handleStartPlay 的计时断言
        getProfile: () => ({ name: 'test', currentMonths: 9 }),
        readProfileForScope: () => ({ name: 'test', currentMonths: 9 }),
        saveProfileForScope: () => null,
        getScope: () => 'guest',
        isGuestScope: () => true,
        isUserScope: () => false,
        isSameOwner: () => true,
        toScope: () => 'guest',
        scopeToUserId: () => '',
        getAllFootprints: () => options.records || [],
        getFootprintsForScope: () => options.records || [],
        mergeServerFootprints: () => options.records || [],
        markFootprintsSynced: () => {},
        fetchAllRecords: () => Promise.resolve({ ok: false }),
        getSession: () => null,
      };
    },
    Page: (d) => { def = d; },
    wx,
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Promise,
  };

  vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: path.basename(rel) });

  const page = Object.assign({}, def);
  page.data = JSON.parse(JSON.stringify(def.data || {}));
  page.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (typeof cb === 'function') cb();
  };
  return { page, calls, timer };
}

function act(extra) {
  return Object.assign({ id: 'act-01', title: '彩色纸条沙沙响', cleanTitle: '彩色纸条沙沙响', coverImage: 'x.png' }, extra || {});
}

/* ---------------- 首页 ---------------- */

test('首页：打开详情只浏览玩法，不计时、不申请凭证、不生成记录', () => {
  const { page, calls, timer } = createPageEnv('pages/index/index.js');
  page.handleSelectActivity({ currentTarget: { dataset: { id: 'act-01' } } });

  assert.equal(page.data.isModalOpen, true, '详情弹窗打开');
  assert.equal(page.data.isPolaroidOpen, false, '只浏览，不进入打卡');
  assert.equal(page.data.currentRecord, null, '不生成记录');
  assert.equal(timer.state.started.length, 0, '不启动计时');
  assert.equal(calls.createActivitySession.length, 0, '不申请参与凭证');
  assert.equal(calls.commits, 0, '不落库');
});

test('首页：记录这次陪玩直接进入打卡草稿，不计时、不建凭证', () => {
  const { page, calls, timer } = createPageEnv('pages/index/index.js');
  page._activityPool = [act()];

  page.handleRecordPlay({ detail: { activity: act() } });

  assert.equal(page.data.isPolaroidOpen, true, '进入拍立得打卡流程');
  assert.equal(page.data.isModalOpen, false, '详情弹窗收起');
  assert.ok(page.data.currentRecord, '生成待编辑草稿');
  assert.equal(page.data.currentRecord.sessionId, '', '不携带参与凭证');
  assert.equal(page.data.currentRecord.durationSeconds, null, '不写计时秒数');
  assert.equal(page.data.currentRecord.durationMinutes, null, '不写时长分钟');
  assert.equal(timer.state.started.length, 0, '不启动计时');
  assert.equal(calls.createActivitySession.length, 0, '不申请凭证');
  assert.equal(calls.commits, 0, '只生成草稿，不落库');
});

test('首页：卡片按钮带 id 时按当前活动生成草稿，保持结构字段', () => {
  const { page } = createPageEnv('pages/index/index.js');
  page._activityPool = [act()];

  page.handleRecordPlay({ currentTarget: { dataset: { id: 'act-01' } } });

  const record = page.data.currentRecord;
  assert.ok(record && /^footprint_/.test(record.id));
  assert.equal(record.activityId, 'act-01');
  assert.equal(record.activityTitle, '彩色纸条沙沙响');
  assert.equal(record.totalCount, 1);
  assert.match(record.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('首页：不保存直接关闭打卡，不产生正式记录', () => {
  const { page, calls } = createPageEnv('pages/index/index.js');
  page._activityPool = [act()];
  page.handleRecordPlay({ detail: { activity: act() } });

  page.handleClosePolaroid({ detail: {} });

  assert.equal(page.data.isPolaroidOpen, false);
  assert.equal(page.data.currentRecord, null);
  assert.equal(calls.commits, 0, '关闭不得落库');
});

/* ---------------- 互动宝库 ---------------- */

test('宝库：打开卡片只是浏览，不计时、不申请凭证、不产生记录', () => {
  const { page, calls, timer } = createPageEnv('pages/vault/vault.js');
  page.handleSelectActivity({ currentTarget: { dataset: { id: 'act-01' } } });

  assert.equal(page.data.isModalOpen, true);
  assert.equal(page.data.isPolaroidOpen, false);
  assert.equal(page.data.currentRecord, null);
  assert.equal(timer.state.started.length, 0, '浏览不启动计时');
  assert.equal(calls.createActivitySession.length, 0, '浏览不申请凭证');
  assert.equal('playStarted' in page.data, false, '不存在「陪玩中」状态字段');
});

test('宝库：记录这次陪玩与首页同口径，直接进入打卡草稿且不落库', () => {
  const { page, calls, timer } = createPageEnv('pages/vault/vault.js');
  page.data.selectedActivity = act();

  page.handleRecordPlay({ detail: { activity: act() } });

  assert.equal(page.data.isPolaroidOpen, true);
  assert.equal(page.data.isModalOpen, false);
  assert.equal(page.data.currentRecord.durationMinutes, null);
  assert.equal(page.data.currentRecord.sessionId, '');
  assert.equal(timer.state.started.length, 0);
  assert.equal(calls.createActivitySession.length, 0);

  page.handleClosePolaroid({ detail: {} });
  assert.equal(calls.commits, 0, '关闭不得落库');
});

/* ---------------- 拍立得弹窗 ---------------- */

function loadPolaroid(commitCalls) {
  let def = null;
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('play-duration') >= 0) return playDuration;
      if (s.indexOf('footprint-commit') >= 0) {
        return {
          commitFootprint: () => { commitCalls.count += 1; return Promise.resolve({ local: 'ok', cloud: 'skipped' }); },
          MESSAGES: { saving: '保存中…', success: '保存成功！', fail: '保存失败，请重试' },
        };
      }
      return { resolveCoverUrl: () => '' };
    },
    Component: (d) => { def = d; },
    wx: { showLoading() {}, hideLoading() {}, showToast() {}, chooseMedia() {}, setStorageSync() {}, getStorageSync() {} },
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Promise,
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'), 'utf8'),
    sandbox,
    { filename: 'polaroid-modal.js' }
  );

  const ctx = {
    data: JSON.parse(JSON.stringify(def.data)),
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent() {},
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });
  return { def, ctx };
}

test('拍立得：不再向界面暴露时长文案与时长 observer', () => {
  const calls = { count: 0 };
  const { def, ctx } = loadPolaroid(calls);

  ctx.data.record = { activityTitle: '测试', durationMinutes: 2 };
  ctx.data.mode = 'create';
  def.observers['visible, records, initialIndex, mode'].call(ctx, true);
  assert.equal('durationText' in ctx.data, false);
  assert.equal('viewDurationText' in ctx.data, false);
  assert.equal(def.observers.record, undefined, '不再有时长文案 observer');
});

test('拍立得：重复点击保存只提交一次', async () => {
  const calls = { count: 0 };
  const { ctx } = loadPolaroid(calls);
  ctx.data.mode = 'create';
  ctx.data.record = { id: 'f1', activityTitle: '测试', durationMinutes: 2 };

  ctx.handleSaveFootprint();
  ctx.handleSaveFootprint();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(calls.count, 1, '同一弹层只落一次');
});

/* ---------------- 日历 ---------------- */

test('日历：次数来自真实记录条数，不再累计时长', () => {
  const records = [
    { id: 'a', date: '2026-11-18', activityTitle: '彩色纸条沙沙响', durationMinutes: 5, timestamp: 3 },
    { id: 'b', date: '2026-11-18', activityTitle: '彩色纸条沙沙响', durationMinutes: null, timestamp: 2 },
    { id: 'c', date: '2026-11-18', activityTitle: '彩色纸条沙沙响', durationMinutes: 0, timestamp: 1 },
  ];
  const { page } = createPageEnv('pages/calendar/calendar.js', { records });
  page.data.weekOffset = 0;
  page.data.selectedDate = null;
  page.refreshCalendarAndRecords();

  const group = page.data.groupedRecords[0].activities[0];
  assert.equal(group.totalCount, 3);
  assert.equal('totalDuration' in group, false, '不再累计陪伴分钟');
  assert.equal('durationText' in group, false, '不再生成时长文案');
});

test('日历：空/未知/短时记录都不产生时长文案', () => {
  const unknown = createPageEnv('pages/calendar/calendar.js', {
    records: [{ id: 'a', date: '2026-11-18', activityTitle: '翻身小飞机', durationMinutes: null, timestamp: 1 }],
  });
  unknown.page.refreshCalendarAndRecords();
  assert.equal('durationText' in unknown.page.data.groupedRecords[0].activities[0], false);

  const short = createPageEnv('pages/calendar/calendar.js', {
    records: [{ id: 'b', date: '2026-11-18', activityTitle: '翻身小飞机', durationMinutes: 0, timestamp: 1 }],
  });
  short.page.refreshCalendarAndRecords();
  assert.equal('durationText' in short.page.data.groupedRecords[0].activities[0], false);
});

test('用户可见 WXML：拍立得与成长足迹不再出现实际陪伴时长文案', () => {
  // 活动建议时长（首页 / 宝库 / 主题弹窗的 ⏱ 胶囊）按产品规则保留，不在此扫描范围。
  const files = [
    'components/polaroid-modal/polaroid-modal.wxml',
    'pages/calendar/calendar.wxml',
  ];
  files.forEach((rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /陪伴 \{\{|durationText|⏱/, rel + ' 仍有实际陪伴时长展示');
  });
});
