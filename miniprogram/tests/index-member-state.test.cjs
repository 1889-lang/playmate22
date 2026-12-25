/**
 * 首页宝宝档案缓存恢复与账号隔离测试（不依赖微信运行时）
 *
 * 背景（2026-11-18）：
 *  - 首页右上角「创建宝宝档案」入口已按要求移除，会员状态门控逻辑一并删除；
 *    宝宝档案改由「宝宝档案」Tab 维护，活动开始前的建档门槛保持不变。
 *  - 本测试保留与移除入口无关的行为验证：服务端档案回写、账号隔离、
 *    首页既有计时/落库语义、头部纯净结构；并新增「入口已移除」断言防止回退。
 *
 * 运行：node --test miniprogram/tests/index-member-state.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const INDEX_JS = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
const INDEX_WXML = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');
const INDEX_WXSS = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxss'), 'utf8');

const { createLoader } = require('./helpers/mini-loader.cjs');
const PROFILE_SCOPE_KEY = 'baby_profile_by_scope';
const TEST_UID = 'test-user';
const TEST_SCOPE = 'u:' + TEST_UID;

// 首页推荐筛选的同口径精简桩：只保留已审核且明确免费的活动
const freeOnly = (list) => (list || []).filter(
  (a) => a && a.reviewStatus === 'approved' && a.pricingType === 'free' && !a.pricingThemeId
);

const flush = () => new Promise((resolve) => setImmediate(resolve));
const makeDeferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

function createEnv(initialStorage, options) {
  const opts = options || {};
  const storage = new Map(Object.entries(initialStorage || {}));
  const calls = { switchTab: [] };

  // 默认以「已登录账号」运行（分区 u:test-user）；opts.guest=true 时模拟游客
  if (opts.guest !== true) {
    if (!storage.has('pm_token')) storage.set('pm_token', 'test-token-no-exp');
    if (!storage.has('pm_user')) storage.set('pm_user', { id: opts.userId || TEST_UID });
  }

  const wx = {
    getStorageSync: (key) => (storage.has(key) ? storage.get(key) : ''),
    setStorageSync: (key, value) => { storage.set(key, value); },
    removeStorageSync: (key) => { storage.delete(key); },
    switchTab: (args) => calls.switchTab.push(args && args.url),
    navigateTo: () => {},
    showToast: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    showModal: () => {},
    chooseMedia: () => {},
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getSystemInfoSync: () => ({ pixelRatio: 1 }),
  };

  const loadUtil = createLoader(wx);
  const loadProfileStore = () => loadUtil(path.join(ROOT, 'utils/profile-store.js'));
  const loadAccountScope = () => loadUtil(path.join(ROOT, 'utils/account-scope.js'));

  let def = null;
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('profile-store') >= 0) return loadProfileStore();
      if (String(p).indexOf('account-scope') >= 0) return loadAccountScope();
      if (String(p).indexOf('auth') >= 0) {
        return {
          getSession: () => (storage.get('pm_token') && storage.get('pm_user'))
            ? { loggedIn: true, userId: (storage.get('pm_user') || {}).id || '', reason: '' }
            : { loggedIn: false, userId: '', reason: 'no-token' },
        };
      }
      if (String(p).indexOf('activity-api') >= 0) {
        return {
          getLocalApprovedActivities: () => (opts.localActivities || []),
          getCachedActivities: () => null,
          fetchApprovedActivities: () => Promise.resolve({ ok: false }),
          filterHomeRecommended: freeOnly,
        };
      }
      if (String(p).indexOf('footprint-commit') >= 0) {
        return { commitFootprint: () => Promise.resolve({ ok: true }) };
      }
      if (String(p).indexOf('vip-modal-page') >= 0) {
        return {
          open: () => {}, close: () => {},
          hideTabBar: () => {}, showTabBar: () => {},
          forceCloseOnPageHide: () => {},
        };
      }
      if (String(p).indexOf('baby-api') >= 0) {
        return { fetchBaby: () => Promise.resolve(opts.baby || { ok: false, data: null }) };
      }
      if (String(p).indexOf('pay-api') >= 0) {
        return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      }
      if (String(p).indexOf('activity-share') >= 0) {
        return { parseShareQuery: () => ({ activityId: '', inviteCode: '' }), buildActivityShareContent: () => ({ title: '', path: '' }) };
      }
      if (String(p).indexOf('invite-store') >= 0) {
        return { stageCode: () => false };
      }
      if (String(p).indexOf('invite-api') >= 0) {
        return { fetchInviteInfo: () => Promise.resolve({ ok: false }) };
      }
      if (String(p).indexOf('invite-flow') >= 0) {
        return { tryAutoBind: () => Promise.resolve(false) };
      }
      return { resolveCoverUrl: (act) => (act && act.coverImage) || '' };
    },
    Page: (d) => { def = d; },
    wx,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  };

  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  assert.ok(def, 'index.js 必须通过 Page() 注册页面');

  const page = {};
  Object.keys(def).forEach((key) => { page[key] = def[key]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return { page, wx, storage, calls, def };
}

/* ---------------- 1. 首页右上角建档入口已移除 ---------------- */

test('场景A：首页右上角「创建宝宝档案」入口及会员门控逻辑已彻底移除（VIP 徽章仅展示、不门控）', () => {
  // wxml：入口节点与事件绑定不存在
  assert.ok(!INDEX_WXML.includes('创建宝宝档案'), 'wxml 不含建档引导文案');
  assert.ok(!INDEX_WXML.includes('mode-pill'), 'wxml 不含建档入口节点');
  assert.ok(!INDEX_WXML.includes('showCreateProfileEntry'), 'wxml 不含建档入口门控状态');
  assert.ok(!INDEX_WXML.includes('goCreateProfile'), 'wxml 不含建档入口事件绑定');
  // wxss：入口样式不存在
  assert.ok(!INDEX_WXSS.includes('mode-pill'), 'wxss 不含建档入口样式');
  assert.ok(!INDEX_WXSS.includes('header-badges'), 'wxss 不含入口容器样式');
  // js：门控状态、查询、跳转方法、会员状态读取全部不存在
  assert.ok(!INDEX_JS.includes('showCreateProfileEntry'), 'js 不含入口门控状态');
  assert.ok(!INDEX_JS.includes('goCreateProfile'), 'js 不含建档跳转方法');
  assert.ok(!INDEX_JS.includes('refreshMembershipState'), 'js 不含旧会员门控查询');
  assert.ok(!INDEX_JS.includes('isMember'), 'js 不含 isMember 门控依据');
  assert.ok(!INDEX_JS.includes('membershipLoaded'), 'js 不含 membershipLoaded 门控状态');
  assert.ok(INDEX_JS.includes('fetchMembershipStatus'), '会员状态查询仅用于 VIP 徽章展示');
  assert.ok(INDEX_JS.includes("require('../../utils/pay-api')"), 'pay-api 仅用于 VIP 徽章状态展示，不参与门控');
});

/* ---------------- 2. 宝宝档案缓存恢复与账号隔离（保留） ---------------- */

test('场景7：本地缓存清空 + 服务端已有档案 → 回写本地并恢复展示', async () => {
  const { page, storage } = createEnv(null, {
    baby: { ok: true, data: { baby: { nickname: '小芽芽' } } },
  });
  page.initHomeData();
  await flush();
  assert.equal(page.data.profile && page.data.profile.name, '小芽芽', '首页恢复档案展示');
  const saved = storage.get(PROFILE_SCOPE_KEY) || {};
  assert.equal(saved[TEST_SCOPE] && saved[TEST_SCOPE].name, '小芽芽', '本地缓存已回写到当前账号分区');
});

test('场景7b：服务端同步失败 → 保留本地现状，不清空不覆盖', async () => {
  const { page, storage } = createEnv(null, {
    baby: { ok: false, data: null },
  });
  page.initHomeData();
  await flush();
  assert.equal(page.data.profile, null, '失败不伪造档案');
  assert.equal(storage.has(PROFILE_SCOPE_KEY), false, '失败不写缓存');
});

test('场景7c：恢复期间本地已被其他流程写入 → 不覆盖已有档案', async () => {
  const deferredBaby = makeDeferred();
  const storageMap = new Map();
  storageMap.set('pm_token', 'test-token-no-exp');
  storageMap.set('pm_user', { id: TEST_UID });
  const wx = {
    getStorageSync: (k) => (storageMap.has(k) ? storageMap.get(k) : ''),
    setStorageSync: (k, v) => { storageMap.set(k, v); },
    removeStorageSync: (k) => { storageMap.delete(k); },
  };
  const loadUtil = createLoader(wx);
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (String(p).indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      if (String(p).indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: true, userId: TEST_UID, reason: '' }) };
      if (String(p).indexOf('baby-api') >= 0) {
        return { fetchBaby: () => deferredBaby.promise };
      }
      if (String(p).indexOf('activity-api') >= 0) {
        return { getLocalApprovedActivities: () => [], getCachedActivities: () => null, fetchApprovedActivities: () => Promise.resolve({ ok: false }), filterHomeRecommended: freeOnly };
      }
      if (String(p).indexOf('vip-modal-page') >= 0) return { showTabBar: () => {}, hideTabBar: () => {}, open: () => {}, close: () => {}, forceCloseOnPageHide: () => {} };
      if (String(p).indexOf('footprint-commit') >= 0) return { commitFootprint: () => {} };
      if (String(p).indexOf('pay-api') >= 0) return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('activity-share') >= 0) {
        return { parseShareQuery: () => ({ activityId: '', inviteCode: '' }), buildActivityShareContent: () => ({ title: '', path: '' }) };
      }
      if (String(p).indexOf('invite-store') >= 0) return { stageCode: () => false };
      if (String(p).indexOf('invite-api') >= 0) return { fetchInviteInfo: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('invite-flow') >= 0) return { tryAutoBind: () => Promise.resolve(false) };
      return { resolveCoverUrl: () => '' };
    },
    Page: (d) => { sandbox.def = d; },
    wx,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  };
  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  const page = {};
  Object.keys(sandbox.def).forEach((k) => { page[k] = sandbox.def[k]; });
  page.data = JSON.parse(JSON.stringify(sandbox.def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };

  page.initHomeData();
  storageMap.set(PROFILE_SCOPE_KEY, { [TEST_SCOPE]: { name: '用户刚建档', currentMonths: 9 } });
  deferredBaby.resolve({ ok: true, data: { baby: { nickname: '服务端旧值' } } });
  await flush();
  assert.notEqual(page.data.profile && page.data.profile.name, '服务端旧值', '不得覆盖期间写入的本地档案');
  const saved = storageMap.get(PROFILE_SCOPE_KEY)[TEST_SCOPE];
  assert.equal(saved.name, '用户刚建档', '本地档案未被覆盖');
  assert.equal(saved.currentMonths, 9, '月龄未被覆盖');
});

test('场景7d：恢复请求返回时账号已切换 → 结果丢弃，不写入新账号分区', async () => {
  const deferredBaby = makeDeferred();
  const storageMap = new Map();
  storageMap.set('pm_token', 'test-token-no-exp');
  storageMap.set('pm_user', { id: 'user-a' });

  const wx = {
    getStorageSync: (k) => (storageMap.has(k) ? storageMap.get(k) : ''),
    setStorageSync: (k, v) => { storageMap.set(k, v); },
    removeStorageSync: (k) => { storageMap.delete(k); },
  };
  const loadUtil = createLoader(wx);
  let def = null;
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (String(p).indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      if (String(p).indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: true, userId: (storageMap.get('pm_user') || {}).id || '', reason: '' }) };
      if (String(p).indexOf('baby-api') >= 0) return { fetchBaby: () => deferredBaby.promise };
      if (String(p).indexOf('activity-api') >= 0) {
        return { getLocalApprovedActivities: () => [], getCachedActivities: () => null, fetchApprovedActivities: () => Promise.resolve({ ok: false }), filterHomeRecommended: freeOnly };
      }
      if (String(p).indexOf('vip-modal-page') >= 0) return { showTabBar: () => {}, hideTabBar: () => {}, open: () => {}, close: () => {}, forceCloseOnPageHide: () => {} };
      if (String(p).indexOf('footprint-commit') >= 0) return { commitFootprint: () => {} };
      if (String(p).indexOf('pay-api') >= 0) return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('activity-share') >= 0) {
        return { parseShareQuery: () => ({ activityId: '', inviteCode: '' }), buildActivityShareContent: () => ({ title: '', path: '' }) };
      }
      if (String(p).indexOf('invite-store') >= 0) return { stageCode: () => false };
      if (String(p).indexOf('invite-api') >= 0) return { fetchInviteInfo: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('invite-flow') >= 0) return { tryAutoBind: () => Promise.resolve(false) };
      return { resolveCoverUrl: () => '' };
    },
    Page: (d) => { def = d; },
    wx,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  };
  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };

  page.initHomeData();
  storageMap.set('pm_user', { id: 'user-b' });
  deferredBaby.resolve({ ok: true, data: { baby: { nickname: 'A的宝宝' } } });
  await flush();

  const map = storageMap.get(PROFILE_SCOPE_KEY) || {};
  assert.equal(map['u:user-a'], undefined, 'A 的响应不得写入任何分区');
  assert.equal(map['u:user-b'], undefined, 'A 的档案绝不能落到 B 的分区');
  assert.equal(page.data.profile, null, '切换账号后不得把上一个账号的档案显示为当前账号档案');
});

/* ---------------- 3. 既有功能回归 ---------------- */

test('场景10：首页既有功能不受影响（记录入口与关闭不落库保留）', () => {
  assert.equal(INDEX_JS.indexOf('commitFootprint'), -1, '首页关闭弹窗不再直接提交足迹');
  assert.ok(INDEX_JS.indexOf('handleRecordPlay') >= 0, '「记录这次陪玩」入口保留');
  assert.ok(INDEX_JS.indexOf('playTimer') === -1, '首页不再使用开始/结束计时');
  assert.ok(INDEX_JS.indexOf('requestActivitySession') === -1, '首页不再因开始陪玩申请参与凭证');
  assert.ok(!INDEX_WXML.includes('记录这次陪玩'), '首页推荐卡片不再直接触发打卡');
  assert.ok(!INDEX_WXML.includes('bindtap="handleRecordPlay"'), '首页卡片无直接记录入口');
  assert.ok(INDEX_WXML.includes('bind:record="handleRecordPlay"'), '详情弹窗记录事件绑定保留');
  assert.ok(INDEX_JS.indexOf("durationMinutes: 1") < 0, '不再硬编码 1 分钟');
  assert.ok(INDEX_JS.indexOf('profileStore.getProfile') >= 0, '档案状态只读当前账号分区（profile-store）');
  assert.ok(INDEX_JS.indexOf("wx.getStorageSync('baby_profile')") < 0, '首页不得再直接读全局 baby_profile（无账号归属）');
  assert.ok(INDEX_WXML.includes('class="vip-badge"'), '首页渲染 VIP 小徽章');
  assert.ok(INDEX_WXML.includes('wx:if="{{hasMembership}}"'), 'VIP 徽章仅有效会员可见');
  assert.ok(INDEX_WXML.includes('bindtap="goToProfile"'), 'VIP 徽章点击进入个人中心');
  assert.ok(INDEX_WXSS.includes('.vip-badge'), 'VIP 徽章样式存在');
  assert.ok(!INDEX_WXML.includes('member-pill'), '旧会员胶囊节点未回退');
  assert.ok(!INDEX_WXSS.includes('.member-pill'), '旧会员胶囊样式未回退');
});

test('场景11：首页头部仅「玩伴日历 + 副标题 + 唯一 VIP 徽章」，无推销与建档入口', () => {
  assert.ok(INDEX_WXML.includes('class="app-title"') && INDEX_WXML.includes('玩伴日历'), '标题保留');
  assert.ok(INDEX_WXML.includes('class="app-subtitle"'), '副标题保留');
  const headerBlock = INDEX_WXML.slice(
    INDEX_WXML.indexOf('<view class="home-header">'),
    INDEX_WXML.indexOf('<view class="featured-card"')
  );
  assert.ok(headerBlock.length > 0, '头部区可定位');
  assert.ok(headerBlock.includes('class="vip-badge"'), '头部 VIP 徽章节点存在');
  assert.ok(headerBlock.includes('♛ VIP'), '头部 VIP 徽章文案存在');
  assert.ok(!headerBlock.includes('会员 · 剩余'), '头部不出现会员剩余天数');
  assert.ok(!headerBlock.includes('开通会员'), '头部不出现开通会员推销');
  assert.ok(!headerBlock.includes('创建宝宝档案'), '头部不含建档引导');
  assert.strictEqual((headerBlock.match(/bindtap/g) || []).length, 1, '头部仅 VIP 徽章一个点击入口');
});

test('场景12：活动开始前建档门槛保持不变（未建档弹窗引导，不静默登录）', () => {
  assert.ok(INDEX_JS.indexOf('先完善宝宝档案') >= 0, '建档门槛提示保留');
  assert.ok(INDEX_JS.indexOf('profileStore.getProfile()') >= 0, '开始活动前只读当前分区档案');
  assert.ok(INDEX_JS.indexOf('switchTab') >= 0, '建档引导跳转宝宝档案 Tab 保留');
});
