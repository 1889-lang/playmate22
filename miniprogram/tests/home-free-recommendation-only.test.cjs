/**
 * 首页每日推荐「只推荐免费活动」测试（2026-11-20 规则）
 *
 * 规则：推荐候选必须同时满足 reviewStatus='approved' + pricingType='free' +
 *       无 pricingThemeId；NULL / vip / 付费专题 / 未审核一律不得进入推荐，
 *       数量不足不补位、无候选展示空状态，且不改变活动收费属性与服务端权限。
 *
 * 运行：node --test miniprogram/tests/home-free-recommendation-only.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { createLoader } = require('./helpers/mini-loader.cjs');

/* ---------- A. 直接加载真实 activity-api.js，测纯筛选函数 ---------- */

// 用桩覆盖 activity-api 的底层依赖，只保留被测试的筛选逻辑
const wxStub = {
  getStorageSync: () => '',
  setStorageSync: () => {},
  removeStorageSync: () => {},
};
const loader = createLoader(wxStub, {
  [path.join(ROOT, 'config/env.js')]: {
    API_ENABLED: false, API_PREFIX: '/api', CACHE_KEY: 'cache', CACHE_TTL: 1000,
  },
  [path.join(ROOT, 'utils/request.js')]: { request: () => Promise.resolve({ ok: false }) },
  [path.join(ROOT, 'utils/asset-url.js')]: { resolveAssetUrl: (v) => v },
  [path.join(ROOT, 'utils/activity-cover.js')]: { guessCoverPath: () => '' },
  [path.join(ROOT, 'data/activities.js')]: { INITIAL_ACTIVITIES: [] },
});
const api = loader(path.join(ROOT, 'utils/activity-api.js'));
const { isHomeRecommendable, filterHomeRecommended } = api;

const act = (id, extra) => Object.assign(
  { id, title: '活动' + id, reviewStatus: 'approved' },
  extra || {},
);

/* 表格：6 种状态组合 */
test('表格① approved + free → 允许进入每日推荐', () => {
  assert.equal(isHomeRecommendable(act('act-01', { pricingType: 'free' })), true);
  const out = filterHomeRecommended([act('act-01', { pricingType: 'free' })]);
  assert.equal(out.length, 1);
});

test('表格② approved + NULL → 不允许', () => {
  assert.equal(isHomeRecommendable(act('act-02', { pricingType: null })), false);
  assert.equal(isHomeRecommendable(act('act-02b')), false, '缺少 pricingType 等同未配置');
  assert.equal(filterHomeRecommended([act('act-02', { pricingType: null })]).length, 0);
});

test('表格③ approved + vip → 不允许', () => {
  assert.equal(isHomeRecommendable(act('act-03', { pricingType: 'vip' })), false);
  assert.equal(filterHomeRecommended([act('act-03', { pricingType: 'vip' })]).length, 0);
});

test('表格④ approved + 付费专题(theme) → 不允许', () => {
  assert.equal(isHomeRecommendable(act('act-04', {
    pricingType: 'theme', pricingThemeId: 'theme-1',
  })), false);
  // 脏数据：标成 free 但带付费主题，也不进入推荐
  assert.equal(isHomeRecommendable(act('act-04b', {
    pricingType: 'free', pricingThemeId: 'theme-1',
  })), false, 'free 却绑定付费主题视为有专题门槛，排除');
});

test('表格⑤ pending_safety_audit + free → 不允许', () => {
  assert.equal(isHomeRecommendable(act('act-05', {
    reviewStatus: 'pending_safety_audit', pricingType: 'free',
  })), false);
});

test('表格⑥ 其他非 approved 状态 + free → 不允许', () => {
  for (const status of ['pending', 'rejected', 'offline', 'draft', '']) {
    assert.equal(isHomeRecommendable(act('act-06', {
      reviewStatus: status, pricingType: 'free',
    })), false, status + ' 不得进入推荐');
  }
});

test('无 id / 非对象候选一律排除', () => {
  assert.equal(isHomeRecommendable(null), false);
  assert.equal(isHomeRecommendable({ pricingType: 'free', reviewStatus: 'approved' }), false);
  assert.equal(filterHomeRecommended(null).length, 0);
  assert.equal(filterHomeRecommended({}).length, 0);
});

/* 数量不足 / 空状态 / 不改写收费配置 */
test('数量不足时只返回符合条件的活动，不拿收费活动补位', () => {
  const raw = [
    act('act-01', { pricingType: 'free' }),
    act('act-02', { pricingType: 'vip' }),
    act('act-03', { pricingType: null }),
    act('act-04', { pricingType: 'theme', pricingThemeId: 'theme-1' }),
    act('act-05', { reviewStatus: 'pending_safety_audit', pricingType: 'free' }),
  ];
  const out = filterHomeRecommended(raw);
  assert.equal(out.length, 1, '只有 1 条合格，不补位');
  assert.equal(out[0].id, 'act-01');
});

test('没有任何免费活动时返回空数组（由页面展示空状态）', () => {
  const raw = [
    act('act-02', { pricingType: 'vip' }),
    act('act-03', { pricingType: null }),
    act('act-04', { pricingType: 'theme', pricingThemeId: 'theme-1' }),
  ];
  assert.deepEqual(filterHomeRecommended(raw), []);
});

test('筛选返回新数组、不改写输入对象收费属性', () => {
  const raw = [
    act('act-01', { pricingType: 'free' }),
    act('act-02', { pricingType: 'vip' }),
  ];
  const before = JSON.parse(JSON.stringify(raw));
  const out = filterHomeRecommended(raw);
  assert.notEqual(out, raw, '返回新数组');
  assert.deepEqual(raw, before, '输入对象未被修改');
  assert.equal(raw[1].pricingType, 'vip', '收费活动配置未被改成 free');
});

/* ---------- B. 首页集成：三条数据源都经 applyActivityList 过滤 ---------- */

const INDEX_JS = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
const INDEX_WXML = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');

function createPageEnv() {
  let def = null;
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('activity-api') >= 0) {
        return Object.assign({}, api, {
          getLocalApprovedActivities: () => [],
          getCachedActivities: () => null,
          fetchApprovedActivities: () => Promise.resolve({ ok: false }),
        });
      }
      if (s.indexOf('records-api') >= 0) {
        return { createActivitySession: () => Promise.resolve({ ok: true }) };
      }
      if (s.indexOf('play-timer') >= 0) {
        return { restore: () => null, start: () => {}, attachSession: () => {}, finish: () => ({ ok: false }) };
      }
      if (s.indexOf('play-duration') >= 0) return { minutesFromSeconds: () => 0 };
      if (s.indexOf('vip-modal-page') >= 0) {
        return { showTabBar: () => {}, hideTabBar: () => {}, open: () => {}, close: () => {}, forceCloseOnPageHide: () => {} };
      }
      if (s.indexOf('baby-api') >= 0) return { fetchBaby: () => Promise.resolve({ ok: false }) };
      if (s.indexOf('profile-store') >= 0) return { getProfile: () => null };
      if (s.indexOf('account-scope') >= 0) return { getScope: () => 'guest', isSameOwner: () => true };
      if (s.indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: false }) };
      return { resolveCoverUrl: (a) => (a && a.coverImage) || '' };
    },
    Page: (d) => { def = d; },
    wx: wxStub, console, setTimeout, clearTimeout, Promise,
  };
  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  assert.ok(def, 'index.js 必须通过 Page() 注册');
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return page;
}

test('首页推荐池只含免费活动，主推与备选都来自合格候选', () => {
  const page = createPageEnv();
  page.applyActivityList([
    act('act-01', { pricingType: 'free' }),
    act('act-20', { pricingType: 'free' }),
    act('act-02', { pricingType: 'vip' }),
    act('act-03', { pricingType: null }),
    act('act-04', { pricingType: 'theme', pricingThemeId: 'theme-1' }),
    act('act-05', { pricingType: 'free' }),
    act('act-06', { reviewStatus: 'pending_safety_audit', pricingType: 'free' }),
  ]);
  assert.equal(page._activityPool.length, 3, '候选池 3 条免费活动');
  assert.equal(page.data.currentActivity.id, 'act-01', '主推取动态候选池第一条，不写死活动 ID');
  assert.deepEqual(
    page.data.backupActivities.map((a) => a.id),
    ['act-20', 'act-05'],
    '备选为候选池其余免费活动',
  );
  assert.ok(
    page.data.backupActivities.every((a) => a.pricingType === 'free' && a.reviewStatus === 'approved'),
    '备选全部为已审核免费活动',
  );
  assert.ok(page._activityPool.every((a) => a.reviewStatus === 'approved' && a.pricingType === 'free' && !a.pricingThemeId));
});

test('首页推荐纯动态：候选池变化后主推随之变化，不写死任何活动 ID', () => {
  const page = createPageEnv();
  // 第一批：只有 act-31 是免费活动 → 主推必为 act-31
  page.applyActivityList([
    act('act-30', { pricingType: 'vip' }),
    act('act-31', { pricingType: 'free' }),
  ]);
  assert.equal(page.data.currentActivity.id, 'act-31', '新免费活动自动成为主推');
  // 第二批：act-31 改为 vip 退出候选池，新增 act-42 免费进池 → 主推变为 act-42
  page.applyActivityList([
    act('act-31', { pricingType: 'vip' }),
    act('act-42', { pricingType: 'free' }),
  ]);
  assert.equal(page.data.currentActivity.id, 'act-42', '退出+新增后主推动态更新，无写死 ID');
  // 第三批：act-42 审核变为非 approved → 自动退出，候选池空 → 推荐位为空
  page.applyActivityList([
    act('act-42', { reviewStatus: 'pending_safety_audit', pricingType: 'free' }),
  ]);
  assert.equal(page.data.currentActivity, null, '审核状态变化后自动退出候选池');
});

test('首页免费活动不足时不用收费活动补位', () => {
  const page = createPageEnv();
  page.applyActivityList([
    act('act-01', { pricingType: 'free' }),
    act('act-02', { pricingType: 'vip' }),
    act('act-03', { pricingType: 'vip' }),
    act('act-04', { pricingType: 'vip' }),
    act('act-05', { pricingType: 'vip' }),
  ]);
  assert.equal(page._activityPool.length, 1, '候选池仅 1 条免费活动');
  assert.equal(page.data.currentActivity.id, 'act-01');
  assert.equal(page.data.backupActivities.length, 0, '不拿会员活动补备选位');
});

test('首页无免费活动时推荐位为空并具备空状态展示', () => {
  const page = createPageEnv();
  page.applyActivityList([
    act('act-02', { pricingType: 'vip' }),
    act('act-03', { pricingType: null }),
    act('act-04', { pricingType: 'theme', pricingThemeId: 'theme-1' }),
    act('act-06', { reviewStatus: 'pending_safety_audit', pricingType: 'free' }),
  ]);
  assert.equal(page.data.currentActivity, null);
  assert.equal(page.data.backupActivities.length, 0);
  assert.ok(INDEX_WXML.includes('class="home-empty"'), 'wxml 有空状态节点');
  assert.ok(INDEX_WXML.includes('wx:if="{{!currentActivity}}"'), '空状态由推荐位为空触发');
  assert.ok(INDEX_WXML.includes('backupActivities.length > 0'), '无备选时不显示「今天还想玩什么」空白区');
});

test('首页入口使用统一筛选函数，详情仍走服务端权限链路，且不再产生开始陪玩凭证', () => {
  assert.ok(INDEX_JS.includes('activityApi.filterHomeRecommended(rawList)'), '三条数据源统一在汇入口过滤');
  assert.ok(INDEX_JS.includes('activityApi.fetchActivityDetail(id)'), '详情仍由服务端判定权限');
  assert.ok(!INDEX_JS.includes('createActivitySession'), '不再因开始陪玩申请参与凭证');
  // 推荐逻辑没有引入任何改写收费字段的代码
  assert.ok(!INDEX_JS.includes('pricingType ='), '首页不改写活动收费类型');
  assert.ok(!INDEX_JS.includes('pricing_type'), '首页不直接写收费字段');
});
