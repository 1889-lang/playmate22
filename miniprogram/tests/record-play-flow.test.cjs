/**
 * 「记录这次陪玩」交互改造专项回归
 *
 * 运行：node --test miniprogram/tests/record-play-flow.test.cjs
 *
 * 覆盖验收 7 项：
 *   1 只查看活动详情不生成足迹
 *   2 点「记录这次陪玩」进入现有打卡流程
 *   3 取消打卡不保存
 *   4 最终确认只生成一条记录
 *   5 离开再进入没有「陪玩中」/「结束陪玩」状态
 *   6 原有成长足迹仍可查看
 *   7 今日推荐 / 互动宝库入口交互一致
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadPage(rel, opts) {
  const options = opts || {};
  let def = null;
  const calls = { sessions: [], commits: 0, saved: [] };
  const timer = {
    started: [], finished: [], cleared: 0,
    start: (o) => timer.started.push(o || {}),
    finish: () => { timer.finished.push(1); return { ok: false }; },
    clear: () => { timer.cleared += 1; },
    attachSession: () => {},
    restore: () => null,
    peek: () => null,
  };
  const api = {
    createActivitySession: (id, o) => { calls.sessions.push([id, o]); return Promise.resolve({ ok: true, data: { sessionId: 'pms_x' } }); },
    fetchActivityDetail: () => Promise.resolve({ ok: false, error: { type: 'network' } }),
  };
  const base = {
    getLocalApprovedActivities: () => [],
    getCachedActivities: () => null,
    fetchApprovedActivities: () => Promise.resolve({ ok: false }),
    findLocalById: () => null,
    mergeActivityDetail: (x) => x,
    filterHomeRecommended: (l) => l || [],
    fetchThemes: () => Promise.resolve({ ok: false }),
    fetchThemeDetail: () => Promise.resolve({ ok: false }),
    fetchMembershipStatus: () => Promise.resolve({ ok: false }),
    fetchBaby: () => Promise.resolve({ ok: false }),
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
    getMarkedDates: () => [],
    mergeServerFootprints: () => options.records || [],
    markFootprintsSynced: () => {},
    fetchAllRecords: () => Promise.resolve({ ok: false }),
    getSession: () => null,
  };
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('play-timer') >= 0) return timer;
      if (s.indexOf('records-api') >= 0) return api;
      if (s.indexOf('activity-api') >= 0) return Object.assign({}, base, api);
      if (s.indexOf('data/themes') >= 0) return { THEMES: [], THEME_RELATIONS: {} };
      if (s.indexOf('activity-cover') >= 0) return { resolveCoverUrl: () => '' };
      if (s.indexOf('vip-modal-page') >= 0) return { open() {}, close() {}, hideTabBar() {}, showTabBar() {}, forceCloseOnPageHide() {} };
      if (s.indexOf('commit-footprint') >= 0) return { commitFootprint: () => { calls.commits += 1; return Promise.resolve({ local: 'ok', cloud: 'skipped' }); } };
      return base;
    },
    Page: (d) => { def = d; },
    wx: {
      getStorageSync: () => '', setStorageSync: () => {}, removeStorageSync: () => {},
      showToast: () => {}, showModal: (o) => { if (options.autoConfirm && o.success) o.success({ confirm: true }); },
      showLoading: () => {}, hideLoading: () => {}, switchTab: () => {}, navigateTo: () => {},
      getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    },
    console, setTimeout, clearTimeout, Date, Math, Number, String, Object, Array, Promise,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: path.basename(rel) });
  const page = Object.assign({}, def);
  page.data = JSON.parse(JSON.stringify(def.data || {}));
  page.setData = function (patch, cb) { Object.assign(this.data, patch); if (typeof cb === 'function') cb(); };
  return { page, calls, timer };
}

const DEMO = { id: 'act-01', title: '彩色纸条沙沙响', cleanTitle: '彩色纸条沙沙响', coverImage: 'x.png' };

test('验收1：只查看活动详情，不生成足迹、不计时、不建凭证', () => {
  ['pages/index/index.js', 'pages/vault/vault.js'].forEach((rel) => {
    const { page, calls, timer } = loadPage(rel);
    page.handleSelectActivity({ currentTarget: { dataset: { id: 'act-01' } } });
    assert.equal(page.data.isModalOpen, true, rel + ' 打开详情');
    assert.equal(page.data.isPolaroidOpen, false, rel + ' 不进入打卡');
    assert.equal(page.data.currentRecord, null, rel + ' 不生成记录');
    assert.equal(calls.commits, 0, rel + ' 不落库');
    assert.equal(calls.sessions.length, 0, rel + ' 不申请凭证');
    assert.equal(timer.started.length, 0, rel + ' 不计时');
  });
});

test('验收2：点「记录这次陪玩」直接进入现有打卡流程', () => {
  ['pages/index/index.js', 'pages/vault/vault.js'].forEach((rel) => {
    const { page, calls } = loadPage(rel);
    page._activityPool = [DEMO];
    page.data.selectedActivity = DEMO;
    page.handleRecordPlay({ detail: { activity: DEMO } });
    assert.equal(page.data.isPolaroidOpen, true, rel + ' 进入拍立得');
    assert.equal(page.data.isModalOpen, false, rel + ' 详情收起');
    assert.equal(page.data.currentRecord.activityId, 'act-01', rel + ' 记录关联活动');
    assert.equal(calls.commits, 0, rel + ' 草稿阶段不落库');
  });
});

test('验收3：取消打卡（关闭不保存）不落库', () => {
  ['pages/index/index.js', 'pages/vault/vault.js'].forEach((rel) => {
    const { page, calls } = loadPage(rel);
    page._activityPool = [DEMO];
    page.handleRecordPlay({ detail: { activity: DEMO } });
    page.handleClosePolaroid({ detail: { saved: false } });
    assert.equal(page.data.isPolaroidOpen, false);
    assert.equal(page.data.currentRecord, null);
    assert.equal(calls.commits, 0, rel + ' 取消不落库');
  });
});

test('验收4：最终确认后只生成一条记录（拍立得幂等守卫）', () => {
  let commitCount = 0;
  let def = null;
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('activity-cover') >= 0) return { resolveCoverUrl: () => '' };
      if (s.indexOf('footprint-commit') >= 0) return {
        commitFootprint: () => { commitCount += 1; return Promise.resolve({ local: 'ok', cloud: 'skipped' }); },
        MESSAGES: { saving: '保存中…', success: '保存成功！', fail: '保存失败，请重试' },
      };
      if (s.indexOf('privacy') >= 0) return { getPrivacySetting: () => Promise.resolve({ needAuthorization: false }) };
      return {};
    },
    Component: (d) => { def = d; },
    wx: { showLoading() {}, hideLoading() {}, showToast() {}, chooseMedia() {}, setStorageSync() {}, getStorageSync() {} },
    console, setTimeout, clearTimeout, Date, Math, Number, String, Object, Array, Promise,
  };
  vm.runInNewContext(read('components/polaroid-modal/polaroid-modal.js'), sandbox, { filename: 'polaroid-modal.js' });
  const ctx = {
    data: JSON.parse(JSON.stringify(def.data)),
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent() {},
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });
  ctx.data.mode = 'create';
  ctx.data.record = { id: 'footprint_1', activityTitle: '测试' };
  ctx.handleSaveFootprint();
  ctx.handleSaveFootprint();
  assert.equal(commitCount, 1, '同一弹层重复点击只落一次');
});

test('验收5：离开详情页再进入，不出现「陪玩中」/「结束陪玩」状态', () => {
  const modalWxml = read('components/activity-modal/activity-modal.wxml');
  const modalJs = read('components/activity-modal/activity-modal.js');
  const pageJsList = [read('pages/index/index.js'), read('pages/vault/vault.js')];
  const pageWxmlList = [read('pages/index/index.wxml'), read('pages/vault/vault.wxml')];

  assert.ok(!modalWxml.includes('started'), '弹窗无 started 两态');
  assert.ok(!modalWxml.includes('开始陪'), '弹窗无「开始陪玩」');
  assert.ok(!modalWxml.includes('结束陪'), '弹窗无「结束陪玩」');
  assert.ok(modalWxml.includes('记录这次陪玩'), '弹窗仅有「记录这次陪玩」');
  assert.ok(!/started\s*:\s*\{/.test(modalJs), '组件无 started 属性');
  pageJsList.forEach((js) => {
    assert.ok(!js.includes('playStarted'), '页面无陪玩中状态字段');
    assert.ok(!js.includes('playTimer'), '页面无计时状态缓存');
    assert.ok(!js.includes('handleStartPlay'), '页面无开始处理');
    assert.ok(!js.includes('handleCompletePlay'), '页面无结束处理');
  });
  pageWxmlList.forEach((wxml) => {
    assert.ok(!wxml.includes('started='), '页面不传 started');
    assert.ok(!wxml.includes('bind:start'), '页面不绑定 start');
    assert.ok(!wxml.includes('bind:finish'), '页面不绑定 finish');
    assert.ok(wxml.includes('bind:record="handleRecordPlay"'), '页面统一绑定 record');
  });
});

test('验收6：原有成长足迹仍能正常查看', () => {
  const calendarJs = read('pages/calendar/calendar.js');
  const calendarWxml = read('pages/calendar/calendar.wxml');
  assert.ok(calendarJs.includes('recordsApi.fetchAllRecords'), '日历仍拉取历史足迹');
  assert.ok(calendarJs.includes('groupedRecords'), '日历仍按日分组展示');
  assert.ok(calendarWxml.includes('groupedRecords'), '日历 WXML 仍渲染分组');
  const storageJs = read('utils/storage.js');
  assert.ok(storageJs.includes('function saveFootprint'), '足迹本地保存入口保留');
});

test('验收7：今日推荐和互动宝库入口交互一致', () => {
  const indexWxml = read('pages/index/index.wxml');
  const vaultWxml = read('pages/vault/vault.wxml');
  const indexJs = read('pages/index/index.js');
  const vaultJs = read('pages/vault/vault.js');
  [indexWxml, vaultWxml].forEach((wxml) => {
    assert.ok(wxml.includes('<activity-modal'), '均使用同一详情组件');
    assert.ok(wxml.includes('bind:record="handleRecordPlay"'), '均绑定同一 record 事件');
  });
  [indexJs, vaultJs].forEach((js) => {
    assert.ok(js.includes('handleRecordPlay'), '均实现同一记录入口');
    assert.ok(js.includes('isPolaroidOpen: true'), '均进入同一拍立得流程');
  });
});

test('验收8：首页推荐卡片无直接打卡入口，记录只保留在详情弹窗', () => {
  const indexWxml = read('pages/index/index.wxml');
  const indexWxss = read('pages/index/index.wxss');
  const modalWxml = read('components/activity-modal/activity-modal.wxml');
  assert.ok(!indexWxml.includes('记录这次陪玩'), '推荐卡片不出现记录按钮文案');
  assert.ok(!indexWxml.includes('bindtap="handleRecordPlay"'), '推荐卡片不直接绑定记录事件');
  assert.ok(indexWxml.includes('bindtap="handleSelectActivity"'), '封面/标题/卡片仍进入详情');
  assert.ok(indexWxml.includes('bind:record="handleRecordPlay"'), '详情弹窗仍绑定记录事件');
  assert.ok(!indexWxss.includes('.start-play-btn'), '首页旧记录按钮样式已移除');
  assert.ok(modalWxml.includes('记录这次陪玩'), '详情弹窗保留记录入口');
});
