/**
 * 状态选玩法 U/E/L/H 四状态测试
 *
 * 覆盖：八个月龄区间与边界、四状态映射准确性、E 待复核排除、L 室内/外出区分、
 *       H 独立玩法与 act-189 排除、审核收费权限复用、服务端未就绪/失败空态、
 *       理由字段真实性、稳定排序、最多三条不补位与首页入口接入。
 *
 * 运行：node --test miniprogram/tests/activity-state-map.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { createLoader } = require('./helpers/mini-loader.cjs');

const wxStub = {
  getStorageSync: () => '',
  setStorageSync: () => {},
  removeStorageSync: () => {}
};

const baseStubs = {
  [path.join(ROOT, 'config/env.js')]: {
    API_ENABLED: false, API_PREFIX: '/api', CACHE_KEY: 'cache', CACHE_TTL: 1000,
  },
  [path.join(ROOT, 'utils/request.js')]: { request: () => Promise.resolve({ ok: false }) },
  [path.join(ROOT, 'utils/asset-url.js')]: { resolveAssetUrl: (v) => v },
  [path.join(ROOT, 'utils/activity-cover.js')]: { guessCoverPath: () => '' },
  [path.join(ROOT, 'data/activities.js')]: { INITIAL_ACTIVITIES: [] },
};

const apiLoader = createLoader(wxStub, baseStubs);
const activityApi = apiLoader(path.join(ROOT, 'utils/activity-api.js'));

const loader = createLoader(wxStub, Object.assign({}, baseStubs, {
  [path.join(ROOT, 'utils/activity-api.js')]: activityApi,
}));
const rec = loader(path.join(ROOT, 'utils/recommendation.js'));
const map = loader(path.join(ROOT, 'data/activity-state-map.js'));

const act = (id, extra) => Object.assign({
  id,
  title: '测试活动' + id,
  reviewStatus: 'approved',
  isReviewed: true,
  pricingType: 'free',
  pricingThemeId: null,
  category: '语言交流',
  duration: '5分钟',
  materials: [],
  steps: [],
  safetyReminder: '成人全程在旁看护，宝宝不适时立即停止。',
}, extra || {});

const A11 = act('act-11', {
  title: '拉长音与小动物叫声',
  category: '语言交流', duration: '5分钟',
  materials: ['动物卡片或绘本（非必须）'], steps: [{ title: '发出拟声' }],
});
const A16 = act('act-16', {
  title: '小小搬运工（软积木抓取）',
  category: '精细动作', duration: '6-8分钟',
  materials: ['大号泡沫软积木3-4块'], steps: [{ title: '散落积木' }],
});
const A20 = act('act-20', {
  title: '俯卧爬行逗引（向前够玩具）',
  category: '大运动', duration: '5-8分钟',
  materials: ['会滚动或发声的可爱玩具'], steps: [{ title: '俯卧逗引' }],
});

const run = (activities, months, opts) => rec.buildRecommendations(Object.assign({
  activities, months, sourceStatus: 'ready',
}, opts || {}));

const reviewed = (id) => {
  const m = map.getActivityStateMap(id);
  return m && m.mappingReviewStatus === 'reviewed' ? m : null;
};

/** 读取真实活动库（baseStubs 把 data/activities.js 桩成空数组，这里单独取真实 200 条做数据完整性校验） */
function loadRealActivities() {
  const ctx = { module: { exports: {} } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'data/activities.js'), 'utf8'), ctx);
  return ctx.module.exports.INITIAL_ACTIVITIES || [];
}

/* 1. 四状态识别 */
test('① U/E/L/H 四种状态均能正确识别', () => {
  assert.deepEqual(rec.STATES, ['U', 'E', 'L', 'H']);
  ['U', 'E', 'L', 'H'].forEach((s) => {
    assert.equal(rec.buildRecommendations({ state: s, activities: [], months: 8, sourceStatus: 'ready' }).state, s);
  });
  assert.equal(rec.buildRecommendations({ state: '未知', activities: [], months: 8, sourceStatus: 'ready' }).state, 'U');
});

/* 2. 八个月龄区间 */
test('② 数字月龄覆盖八个标准区间及上下边界', () => {
  const cases = [
    [1, '1-3个月'], [3, '1-3个月'], [4, '4-6个月'], [6, '4-6个月'],
    [7, '7-9个月'], [9, '7-9个月'], [10, '10-12个月'], [12, '10-12个月'],
    [13, '13-18个月'], [18, '13-18个月'], [19, '19-24个月'], [24, '19-24个月'],
    [25, '25-30个月'], [30, '25-30个月'], [31, '31-36个月'], [36, '31-36个月'],
  ];
  cases.forEach(([months, band]) => assert.equal(rec.monthsToAgeBand(months), band));
});

/* 3. 月龄边界 */
test('③ 0、null、非整数、越界月龄不设默认值', () => {
  assert.equal(rec.monthsToAgeBand(0), null);
  assert.equal(rec.getAgeBandStatus(0).code, 'tooYoung');
  assert.equal(rec.getAgeBandStatus(null).code, 'missing');
  assert.equal(rec.getAgeBandStatus(undefined).code, 'missing');
  assert.equal(rec.monthsToAgeBand(36), '31-36个月');
  [37, -1, 7.5, 'abc', NaN, {}].forEach((v) => {
    assert.equal(rec.monthsToAgeBand(v), null);
    assert.equal(rec.getAgeBandStatus(v).code, 'invalid');
  });
});

/* 4. U 原有结果不变 */
test('④ U 原有 act-11、act-16 结果不变', () => {
  const result = run([A11, A16], 8, { state: 'U' });
  assert.deepEqual(result.items.map((i) => i.id), ['act-11', 'act-16']);
  result.items.forEach((i) => assert.ok(i.reasons.length >= 3));
});

/* 5. U 正式映射仅两条 */
test('⑤ U 正式映射仅 act-11 与 act-16，映射字段准确', () => {
  const uMaps = map.ACTIVITY_STATE_MAPS.filter(
    (m) => m.mappingReviewStatus === 'reviewed' && m.stateTags.includes('U')
  );
  assert.deepEqual(uMaps.map((m) => m.activityId), ['act-11', 'act-16']);
  uMaps.forEach((m) => {
    assert.equal(m.scene, '室内');
    assert.equal(m.primaryAgeBand, '7-9个月');
    assert.equal(m.hBriefPlay, null);
  });
  assert.ok(rec.getMapping('act-11'));
  assert.equal(rec.getMapping('act-999'), null);
});

/* 6. E 按正式映射筛选 */
test('⑥ E 状态按正式映射筛选出 act-20', () => {
  const result = run([A11, A16, A20], 8, { state: 'E' });
  assert.deepEqual(result.items.map((i) => i.id), ['act-20']);
  assert.ok(reviewed('act-20').stateTags.includes('E'));
});

/* 7. E 待复核不进入正式结果 */
test('⑦ E 待复核的 10 条非大运动活动不进入正式结果', () => {
  ['act-39', 'act-44', 'act-77', 'act-85', 'act-116', 'act-129', 'act-135', 'act-148', 'act-154', 'act-198'].forEach((id) => {
    assert.equal(reviewed(id), null, id + ' 无 reviewed 映射');
    const m = map.getActivityStateMap(id);
    assert.ok(m && m.mappingReviewStatus === 'pending_review', id + ' 标记待复核');
  });
  const pendingE = act('act-39', { category: '精细动作' });
  assert.equal(run([pendingE], 13, { state: 'E' }).items.length, 0);
});

/* 8. L 室内与外出备选区分 */
test('⑧ L 状态正确筛选室内与户外/场馆备选', () => {
  // 室内默认可选：act-01（4-6个月，室内）
  const A01 = act('act-01', { category: '感官认知' });
  assert.deepEqual(run([A01], 5, { state: 'L' }).items.map((i) => i.id), ['act-01']);
  // 户外活动默认不展示，显式 outdoor 才展示：act-56（4-6个月，户外）
  const A56 = act('act-56', { category: '感官认知' });
  assert.equal(run([A56], 5, { state: 'L' }).items.length, 0, '默认优先室内，户外不展示');
  assert.deepEqual(run([A56], 5, { state: 'L', scenePreference: 'outdoor' }).items.map((i) => i.id), ['act-56']);
  // 普通大运动 act-54 不因 L 标签进入低刺激
  assert.equal(reviewed('act-54'), null, 'act-54 无正式映射');
});

/* 9. H 独立玩法 */
test('⑨ H 状态必须有独立玩法说明且能展示', () => {
  const A87 = act('act-87', { category: '语言交流' });
  const result = run([A87], 2, { state: 'H' });
  assert.deepEqual(result.items.map((i) => i.id), ['act-87']);
  assert.ok(result.items[0].hBriefPlay, 'H 卡片带独立玩法');
  assert.ok(result.items[0].reasons.some((r) => r.indexOf('接手就能玩') >= 0));
});

/* 10. act-189 排除 */
test('⑩ act-189 不进入 H 候选（依赖交接信息）', () => {
  const m = map.getActivityStateMap('act-189');
  assert.ok(m && m.mappingReviewStatus === 'pending_review', 'act-189 待复核');
  const A189 = act('act-189', { category: '语言交流' });
  assert.equal(run([A189], 20, { state: 'H' }).items.length, 0);
});

/* 11. 未复核映射不进入候选 */
test('⑪ 未复核映射（pending_review）不进入任何状态候选', () => {
  const pend = map.ACTIVITY_STATE_MAPS.filter((m) => m.mappingReviewStatus === 'pending_review');
  assert.ok(pend.length > 0);
  pend.forEach((m) => assert.equal(reviewed(m.activityId), null));
});

/* 12. 非 approved 排除 */
test('⑫ 非 approved 活动即使有映射也不进入候选', () => {
  const pending = act('act-11', { reviewStatus: 'pending_safety_audit' });
  assert.equal(activityApi.isHomeRecommendable(pending), false);
  assert.equal(run([pending], 8, { state: 'U' }).items.length, 0);
  assert.equal(run([A11, pending], 8, { state: 'U' }).items.length, 1);
});

/* 13. pricingType 为空 */
test('⑬ pricingType=null 或缺失不作为免费活动', () => {
  assert.equal(activityApi.isHomeRecommendable(act('act-11', { pricingType: null })), false);
  assert.equal(run([act('act-11', { pricingType: null })], 8, { state: 'U' }).items.length, 0);
  const missing = act('act-11');
  delete missing.pricingType;
  assert.equal(run([missing], 8, { state: 'U' }).items.length, 0);
});

/* 14. VIP 与主题 */
test('⑭ VIP 与付费专题活动不作为游客免费活动', () => {
  const vip = act('act-11', { pricingType: 'vip' });
  const theme = act('act-16', { pricingType: 'free', pricingThemeId: 'theme-1' });
  assert.equal(run([vip, theme], 8, { state: 'U' }).items.length, 0);
  assert.equal(run([A11, theme], 8, { state: 'U' }).items.length, 1);
});

/* 15. 服务端未就绪/失败/空数组 */
test('⑮ 服务端 loading、error、空数组均不使用本地数据兜底', () => {
  ['loading', 'error'].forEach((s) => {
    const r = run([A11, A16], 8, { state: 'U', sourceStatus: s });
    assert.equal(r.items.length, 0);
  });
  assert.equal(run([A11, A16], 8, { state: 'U', sourceStatus: 'error' }).message, rec.EMPTY_MESSAGES.serverError);
  assert.equal(run([], 8, { state: 'U' }).items.length, 0, '空数组不补位');
});

/* 16. 月龄不匹配 */
test('⑯ 月龄不匹配时按空态处理，不推荐', () => {
  [1, 6, 10, 18, 24, 30, 36].forEach((months) => {
    const r = run([A11, A16], months, { state: 'U' });
    assert.equal(r.items.length, 0);
    assert.equal(r.message, '暂时没有符合条件的免费玩法。');
  });
  assert.equal(run([A11], 0, { state: 'U' }).message, '这个月龄的专属玩法还在准备中。');
  assert.equal(run([A11], null, { state: 'U' }).message, '先选择宝宝月龄，再为你推荐合适的玩法。');
});

/* 17. 最多三条不补位；U 可使用同月龄通用玩法，但仍受上限约束 */
test('⑰ 候选不足不补位，最多展示三条', () => {
  assert.equal(rec.MAX_RECOMMENDATIONS, 3);
  assert.equal(run([A11, A16, A20], 9, { state: 'U' }).items.length, 3);
});

/* 18. 理由真实性 */
test('⑱ 推荐理由只引用真实字段，不写不存在材料', () => {
  const a11 = run([A11], 8, { state: 'U' }).items[0];
  assert.ok(a11.reasons.includes('适合 7-9 个月'));
  assert.ok(a11.reasons.includes('室内即可玩'));
  assert.ok(a11.reasons.includes('约 5分钟'));
  assert.ok(a11.reasons.includes('可以从发出拟声开始'));
  assert.ok(!a11.reasons.some((r) => r.indexOf('卡片') >= 0), '非必须材料不写成理由');
  const a16 = run([A16], 8, { state: 'U' }).items[0];
  assert.ok(a16.reasons.some((r) => r.indexOf('大号泡沫软积木') >= 0));
  assert.ok(!a16.reasons.some((r) => r.indexOf('篮子') >= 0), '步骤里的篮子不写成必需材料');
});

/* 19. 稳定排序 */
test('⑲ 同一输入结果顺序稳定，保持服务端列表顺序', () => {
  const first = run([A16, A11], 8, { state: 'U' });
  const second = run([A16, A11], 8, { state: 'U' });
  assert.deepEqual(first, second);
  assert.deepEqual(first.items.map((i) => i.id), ['act-16', 'act-11']);
});

/* 20. 首页四状态切换与详情链路 */
test('⑳ 首页四状态入口接入、切换清理旧结果、点击走既有详情链路', () => {
  const INDEX_JS = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
  const INDEX_WXML = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
  assert.ok(INDEX_JS.includes("require('../../utils/recommendation')"));
  assert.ok(INDEX_WXML.includes('handleStateEntryTap'));
  // 状态标签由 stateTabs 数据渲染，label 定义在 index.js，WXML 用 data-state 传键
  ['不知道玩什么', '精力旺盛', '烦躁，想低刺激', '换个人来陪'].forEach((label) => {
    assert.ok(INDEX_JS.includes(label), '存在状态入口定义：' + label);
  });
  assert.ok(INDEX_WXML.includes('data-state='));
  assert.ok(INDEX_WXML.includes('stateTabs'));
  assert.ok(INDEX_JS.includes('activityApi.fetchActivityDetail(id)'), '详情仍走服务端权限校验');

  let def = null;
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('activity-api') >= 0) return Object.assign({}, activityApi, {
        getLocalApprovedActivities: () => [],
        getCachedActivities: () => null,
        fetchApprovedActivities: () => Promise.resolve({ ok: false }),
        fetchActivityDetail: () => Promise.resolve({ ok: true, data: { activity: A11 } }),
      });
      if (s.indexOf('recommendation') >= 0) return rec;
      if (s.indexOf('profile-store') >= 0) return { getProfile: () => ({ currentMonths: 8 }) };
      if (s.indexOf('account-scope') >= 0) return { getScope: () => 'guest', isSameOwner: () => true };
      if (s.indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: false }) };
      if (s.indexOf('baby-api') >= 0) return { fetchBaby: () => Promise.resolve({ ok: false }) };
      if (s.indexOf('vip-modal-page') >= 0) {
        return { showTabBar: () => {}, hideTabBar: () => {}, open: () => {}, close: () => {}, forceCloseOnPageHide: () => {} };
      }
      return { resolveCoverUrl: (a) => (a && a.coverImage) || '' };
    },
    Page: (d) => { def = d; },
    wx: wxStub, console, setTimeout, clearTimeout, Promise,
  };
  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };

  page.applyServerStateSource({ ok: true, data: { items: [A11, A16] } });
  page.handleStateEntryTap({ currentTarget: { dataset: { state: 'U' } } });
  assert.deepEqual(page.data.stateRecommendations.map((i) => i.id), ['act-11', 'act-16']);
  assert.equal(page.data.activeState, 'U');

  // 切到 E：act-20 占位时不应残留 U 结果
  page.applyServerStateSource({ ok: true, data: { items: [A20] } });
  page.handleStateEntryTap({ currentTarget: { dataset: { state: 'E' } } });
  assert.deepEqual(page.data.stateRecommendations.map((i) => i.id), ['act-20']);
  assert.equal(page.data.activeState, 'E');
  assert.ok(!page.data.stateRecommendations.some((i) => i.id === 'act-11'), '切换后无旧状态卡片残留');

  // loading 期间已打开结果时，服务端返回后应原地刷新，而不是一直停在加载态
  page.data.stateSourceStatus = 'loading';
  page._stateServerItems = [];
  page.handleStateEntryTap({ currentTarget: { dataset: { state: 'E' } } });
  assert.equal(page.data.stateEmptyCode, 'loading');
  page.applyServerStateSource({ ok: true, data: { items: [A20] } });
  assert.deepEqual(page.data.stateRecommendations.map((i) => i.id), ['act-20']);
  assert.equal(page.data.stateAgeLabel, '7-9个月');

  page.applyServerStateSource({ ok: false });
  page.handleStateEntryTap({ currentTarget: { dataset: { state: 'H' } } });
  assert.equal(page.data.stateRecommendations.length, 0);
  assert.equal(page.data.stateEmptyMessage, '暂时无法获取可推荐的玩法，请稍后再试。');
  assert.equal(page.data.stateEmptyAction, 'retry');

  // 无 data-state 时默认 U
  page.applyServerStateSource({ ok: true, data: { items: [A11] } });
  page.handleStateEntryTap();
  assert.equal(page.data.activeState, 'U');
  assert.deepEqual(page.data.stateRecommendations.map((i) => i.id), ['act-11']);
});

/* ============================================================
 * 本轮补充：四状态收尾（㉑-㉚）
 * 覆盖：跨月龄筛选、H 数据完整性、act-119 排除、去重、H 安全提醒、
 *       安全缺失降级、每日推荐不受影响、候选不足、加载失败/无结果、P1 隔离
 * ============================================================ */

/* ㉑ 四状态跨月龄筛选 */
test('㉑ 四种状态在各自映射月龄出结果，无映射月龄空态且不跨月龄补位', () => {
  // U：仅 7-9 月龄（首版行为）；其余月龄空态
  assert.deepEqual(run([A11, A16], 8, { state: 'U' }).items.map((i) => i.id), ['act-11', 'act-16']);
  [1, 4, 10, 13, 19, 25, 31].forEach((m) => {
    assert.equal(run([A11, A16], m, { state: 'U' }).items.length, 0, 'U ' + m + ' 月龄空态');
  });
  // E：31-36 月龄无映射，其余月龄有；取 1-3 月龄 act-24 与 31-36 月龄空态
  assert.deepEqual(run([act('act-24')], 2, { state: 'E' }).items.map((i) => i.id), ['act-24']);
  assert.equal(run([act('act-24')], 33, { state: 'E' }).items.length, 0, 'E 31-36 月龄无映射，不跨月龄补位');
  // L：全月龄覆盖，取 4-6 月龄 act-01
  assert.deepEqual(run([act('act-01')], 5, { state: 'L' }).items.map((i) => i.id), ['act-01']);
  // H：全月龄覆盖，1-3 月龄 act-87、31-36 月龄 act-200
  assert.deepEqual(run([act('act-87')], 2, { state: 'H' }).items.map((i) => i.id), ['act-87']);
  assert.deepEqual(run([act('act-200')], 33, { state: 'H' }).items.map((i) => i.id), ['act-200']);
  // 月龄不符绝不进入：4-6 月龄的 act-91 放进 2 月龄 H 请求
  assert.equal(run([act('act-91')], 2, { state: 'H' }).items.length, 0, 'H 4-6 月龄活动不进入 2 月龄');
});

/* ㉒ H 数据完整性 */
test('㉒ H 正式映射 26 条全部具备独立 3 分钟玩法、完整句、真实安全提醒', () => {
  const realActs = loadRealActivities();
  assert.equal(realActs.length, 200, '活动库仍为 200 条（本轮未改 activities.js）');
  const byId = {};
  realActs.forEach((a) => { byId[a.id] = a; });
  const hMaps = map.ACTIVITY_STATE_MAPS.filter(
    (m) => m.mappingReviewStatus === 'reviewed' && m.stateTags.includes('H')
  );
  assert.equal(hMaps.length, 26, 'H reviewed 应为 26 条（act-119 / act-189 / act-195 已排除）');
  hMaps.forEach((m) => {
    const t = String(m.hBriefPlay || '');
    assert.ok(t.length > 0, m.activityId + ' 有独立玩法说明');
    assert.ok(/3\s*分钟/.test(t), m.activityId + ' 明确约 3 分钟');
    assert.ok(/。$/.test(t), m.activityId + ' 以完整句号结尾（无截断）');
    const src = byId[m.activityId];
    assert.ok(src, m.activityId + ' 在活动库中存在');
    assert.ok(String(src.safetyReminder || '').trim().length > 0, m.activityId + ' 有真实安全提醒');
  });
});

/* ㉓ act-119 排除 */
test('㉓ act-119（需父母两人同时在场）不进入 H 与 L', () => {
  const m = map.getActivityStateMap('act-119');
  assert.ok(m && m.mappingReviewStatus === 'pending_review', 'act-119 已标记待复核');
  const A = act('act-119', { category: '语言交流' });
  assert.equal(run([A], 2, { state: 'H' }).items.length, 0, 'H 不返回 act-119');
  assert.equal(run([A], 2, { state: 'L' }).items.length, 0, 'L 不返回 act-119（需双人，不适合单人陪玩）');
});

/* ㉔ 结果去重 */
test('㉔ 同一活动重复入参只返回一次，不占多条名额', () => {
  const one = run([A11, act('act-11'), act('act-11')], 8, { state: 'U' });
  assert.deepEqual(one.items.map((i) => i.id), ['act-11']);
  const mixed = run([A11, A16, act('act-16'), act('act-11')], 8, { state: 'U' });
  assert.deepEqual(mixed.items.map((i) => i.id), ['act-11', 'act-16'], '顺序稳定且不重复');
});

/* ㉕ H 安全提醒原文 */
test('㉕ H 卡片携带活动库真实 safetyReminder 原文，非 H 状态不携带', () => {
  const src = '成人全程在旁，宝宝哭闹、扭头时立即停止。';
  const h = run([act('act-87', { safetyReminder: src })], 2, { state: 'H' });
  assert.equal(h.items[0].hSafety, src, '与活动字段逐字一致');
  const u = run([act('act-11', { safetyReminder: src })], 8, { state: 'U' });
  assert.equal(u.items[0].hSafety, '', 'U 不携带 hSafety');
});

/* ㉖ H 安全缺失时不推荐，避免交接卡缺少必要安全边界 */
test('㉖ 活动缺 safetyReminder 时不得进入 H 推荐', () => {
  const a = act('act-87');
  delete a.safetyReminder;
  const h = run([a], 2, { state: 'H' });
  assert.equal(h.items.length, 0);
  assert.equal(h.emptyCode, 'noEligible');
});

/* ㉗ 每日推荐不受影响 */
test('㉗ 状态推荐不改写每日推荐候选池与主推/备选结构', () => {
  const INDEX_JS = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
  assert.ok(INDEX_JS.includes('activityApi.filterHomeRecommended(rawList)'), '每日推荐仍走同一筛选');
  assert.ok(INDEX_JS.includes('const currentActivity = list[0] || null;'), '主推仍取第一条');
  assert.ok(INDEX_JS.includes('const backupActivities = list.slice(1, 4);'), '备选仍取 1..4');
  const start = INDEX_JS.indexOf('handleStateEntryTap');
  const tap = INDEX_JS.slice(start, INDEX_JS.indexOf('buildActivityBrief', start));
  assert.ok(tap.includes('stateRecommendations'), '状态结果写入独立字段');
  assert.ok(!tap.includes('_activityPool ='), '不改写每日推荐池');
  assert.ok(!tap.includes('currentActivity'), '不改写主推');
  assert.ok(!tap.includes('backupActivities'), '不改写备选');
});

/* ㉘ 候选不足不补位 */
test('㉘ 合格候选不足时按实际数量返回，绝不用相邻月龄或不匹配活动补位', () => {
  const a = run([A11], 8, { state: 'U' });
  assert.equal(a.items.length, 1, '只有 1 条就返回 1 条');
  const b = run([A11, act('act-01')], 8, { state: 'U' });
  assert.deepEqual(b.items.map((i) => i.id), ['act-11'], '4-6 月龄活动不补进 7-9 月龄 U');
  const c = run([A11, act('act-39')], 8, { state: 'U' });
  assert.deepEqual(c.items.map((i) => i.id), ['act-11'], '待复核活动不补位');
});

/* ㉙ 加载失败 / 无结果 */
test('㉙ E/L/H 在加载失败与服务端未就绪时给出合理空态，不展示旧结果', () => {
  ['E', 'L', 'H'].forEach((st) => {
    const err = run([A11], 8, { state: st, sourceStatus: 'error' });
    assert.equal(err.items.length, 0);
    assert.equal(err.message, rec.EMPTY_MESSAGES.serverError, st + ' 失败文案');
    const loading = run([A11], 8, { state: st, sourceStatus: 'loading' });
    assert.equal(loading.items.length, 0);
    assert.equal(loading.message, rec.EMPTY_MESSAGES.loading, st + ' 加载文案');
  });
  ['E', 'L', 'H'].forEach((st) => {
    const empty = run([], 8, { state: st });
    assert.equal(empty.items.length, 0);
    assert.equal(empty.message, rec.EMPTY_MESSAGES.noEligible, st + ' 无结果文案');
  });
});

/* ㉚ 与 P1 小报隔离 */
test('㉚ 状态推荐与小报 P1 模块互不依赖', () => {
  const recSrc = fs.readFileSync(path.join(ROOT, 'utils/recommendation.js'), 'utf8');
  const mapSrc = fs.readFileSync(path.join(ROOT, 'data/activity-state-map.js'), 'utf8');
  assert.ok(!/report-/.test(recSrc), 'recommendation 不引用小报模块');
  assert.ok(!/report-/.test(mapSrc), '映射表不引用小报模块');
  ['utils/report-data.js', 'utils/report-canvas.js', 'utils/report-store.js', 'utils/report-altplay.js']
    .forEach((f) => assert.ok(fs.existsSync(path.join(ROOT, f)), f + ' 仍独立存在'));
  assert.ok(!/reviewStatus\s*:/.test(mapSrc), '映射表不写入审核状态');
  assert.ok(!/pricingType\s*:/.test(mapSrc), '映射表不写入收费字段');
});

/* ㉛ U 同月龄通用灵感：只在没有 U 专属映射时使用其它已复核状态，且专属映射优先 */
test('㉛ U 支持同月龄通用灵感，专属映射优先且不跨月龄', () => {
  const fallback = run([A20], 8, { state: 'U' });
  assert.deepEqual(fallback.items.map((i) => i.id), ['act-20']);
  assert.equal(fallback.items[0].matchType, 'ageFallback');
  assert.ok(fallback.items[0].reasons.includes('这个月龄的通用玩法'));

  const mixed = run([A20, A16, A11], 8, { state: 'U' });
  assert.deepEqual(mixed.items.map((i) => i.id), ['act-16', 'act-11', 'act-20']);
  assert.deepEqual(mixed.items.map((i) => i.matchType), ['stateMatch', 'stateMatch', 'ageFallback']);

  const a01 = act('act-01');
  assert.deepEqual(run([a01], 5, { state: 'U' }).items.map((i) => i.id), ['act-01']);
  assert.equal(run([a01], 8, { state: 'U' }).items.length, 0, '不跨月龄补位');
});

/* ㉜ 空态元信息：页面可据此展示月龄、原因与下一步操作 */
test('㉜ 空态返回明确代码、月龄和行动入口', () => {
  const noProfile = run([A11], null, { state: 'U' });
  assert.equal(noProfile.emptyCode, 'noProfile');
  assert.equal(noProfile.emptyAction, 'profile');

  const empty = run([], 8, { state: 'E' });
  assert.equal(empty.emptyCode, 'noEligible');
  assert.equal(empty.emptyAction, 'library');
  assert.equal(empty.ageBand, '7-9个月');
  assert.ok(empty.emptyDesc.includes('待审'));
  assert.ok(empty.emptyDesc.includes('收费未配置'));

  const error = run([], 8, { state: 'H', sourceStatus: 'error' });
  assert.equal(error.emptyCode, 'serverError');
  assert.equal(error.emptyAction, 'retry');
});

/* ㉝ 页面结构：状态入口、结果、空态行动与封面均接入现有详情链路 */
test('㉝ 状态面板具备加载、空态行动、关闭与统一卡片详情入口', () => {
  const INDEX_JS = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
  const INDEX_WXML = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
  const INDEX_WXSS = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxss'), 'utf8');
  ['renderActiveState', 'handleCloseStateEntry', 'handleStateEmptyAction', 'handleRetryStateSource']
    .forEach((name) => assert.ok(INDEX_JS.includes(name), name + ' 已实现'));
  ['state-panel', 'state-loading', 'state-empty-btn', 'handleCloseStateEntry', 'handleStateEmptyAction', 'handleSelectActivity']
    .forEach((name) => assert.ok(INDEX_WXML.includes(name), name + ' 已接入'));
  assert.ok(INDEX_WXML.includes('约 3 分钟交接卡'));
  assert.ok(INDEX_WXML.includes('state-card-cover-box'));
  assert.ok(INDEX_WXSS.includes('.state-panel'));
  assert.ok(INDEX_WXSS.includes('.state-card-cover-box'));
});
