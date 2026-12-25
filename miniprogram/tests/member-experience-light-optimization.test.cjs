/**
 * 会员体验轻量优化回归测试（2026-11-20）
 *
 * 覆盖三处改动：
 *   1) 误导文案「全部活动」→「会员专享活动」+ 付费专题脚注
 *   2) 个人中心会员卡片双态（服务端 hasMembership 驱动 + 有效期行）
 *   3) 首页问候语旁 VIP 小徽章（同一服务端字段驱动，点击回个人中心）
 *
 * 同时验证：购买/邀请来源统一展示、过期自动回落、当日到期口径、
 * 首页每日推荐与购买/专题解锁逻辑未受影响。
 *
 * 运行：node --test miniprogram/tests/member-experience-light-optimization.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PROFILE_JS = read('pages/profile/profile.js');
const PROFILE_WXML = read('pages/profile/profile.wxml');
const PROFILE_WXSS = read('pages/profile/profile.wxss');
const INDEX_JS = read('pages/index/index.js');
const INDEX_WXML = read('pages/index/index.wxml');
const INDEX_WXSS = read('pages/index/index.wxss');
const VIP_MODAL_JS = read('components/vip-modal/vip-modal.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const localDate = (value) => {
  const d = new Date(value);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
};

function createStorage(seed) {
  const store = Object.assign({}, seed || {});
  return {
    store,
    getStorageSync: (key) => (key in store ? store[key] : ''),
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
  };
}
const loggedInSeed = (userId) => ({
  pm_token: 'test-token-no-exp',
  pm_user: { id: userId || 'u-member' },
});

/* -------------------- 个人中心页面加载器 -------------------- */
function loadProfile(opts) {
  const options = opts || {};
  const storage = createStorage(Object.assign(loggedInSeed(), options.storageSeed || {}));
  let status = options.status || {
    ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 },
  };
  const calls = { switchTab: [], modal: [] };
  const wx = Object.assign({}, storage, {
    switchTab: (a) => calls.switchTab.push(a && a.url),
    navigateTo: () => {},
    showToast: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    showModal: (a) => {
      calls.modal.push(a);
      if (options.confirmLogout && a && a.success) a.success({ confirm: true });
    },
    getEnterOptionsSync: () => ({ query: {} }),
    getLaunchOptionsSync: () => ({ query: {} }),
  });
  const loadUtil = createLoader(wx);
  const payApi = {
    fetchMembershipStatus: () => {
      const next = typeof status === 'function' ? status() : status;
      return Promise.resolve(next);
    },
  };
  let def = null;
  const sandbox = {
    require: (p) => {
      if (p.indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (p.indexOf('member-store') >= 0) return loadUtil(path.join(ROOT, 'utils/member-store.js'));
      if (p.indexOf('invite-store') >= 0) return loadUtil(path.join(ROOT, 'utils/invite-store.js'));
      if (p.indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      if (p.indexOf('auth') >= 0) return loadUtil(path.join(ROOT, 'utils/auth.js'));
      if (p.indexOf('pay-api') >= 0) return payApi;
      if (p.indexOf('invite-flow') >= 0) return { tryAutoBind: () => Promise.resolve({ ok: false }) };
      if (p.indexOf('cloud-consent') >= 0) {
        return { isCloudSaveEnabled: () => false, grant: () => ({ ok: true }), revoke: () => ({ ok: true }) };
      }
      if (p.indexOf('baby-api') >= 0) {
        return { fetchBaby: () => Promise.resolve({ ok: false }), saveBaby: () => Promise.resolve({ ok: false }) };
      }
      if (p.indexOf('invite-api') >= 0) {
        return { fetchInviteInfo: () => Promise.resolve({ ok: false }), fetchInviteProgress: () => Promise.resolve({ ok: false }), bindInviteCode: () => Promise.resolve({ ok: false }) };
      }
      if (p.indexOf('feedback-api') >= 0) return { submitFeedback: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('redeem-api') >= 0) return { redeem: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('vip-modal-page') >= 0) {
        return { open: () => {}, close: () => {}, hideTabBar: () => {}, showTabBar: () => {}, forceCloseOnPageHide: () => {} };
      }
      throw new Error('意外的 require: ' + p);
    },
    Page: (d) => { def = d; },
    wx, console, setTimeout, clearTimeout,
  };
  vm.runInNewContext(PROFILE_JS, sandbox, { filename: 'profile.js' });
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return { page, storage, calls };
}

/* -------------------- 首页页面加载器 -------------------- */
function loadIndex(opts) {
  const options = opts || {};
  const storage = createStorage(options.guest ? {} : loggedInSeed(options.userId));
  let status = options.status || {
    ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 },
  };
  const calls = { switchTab: [], statusCalls: 0 };
  const wx = Object.assign({}, storage, {
    switchTab: (a) => calls.switchTab.push(a && a.url),
    navigateTo: () => {},
    showToast: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    showModal: () => {},
    chooseMedia: () => {},
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getSystemInfoSync: () => ({ pixelRatio: 1 }),
  });
  const loadUtil = createLoader(wx);
  const payApi = {
    fetchMembershipStatus: () => {
      calls.statusCalls += 1;
      const next = typeof status === 'function' ? status() : status;
      return Promise.resolve(next);
    },
  };
  let def = null;
  const sandbox = {
    require: (p) => {
      if (p.indexOf('pay-api') >= 0) return payApi;
      if (p.indexOf('auth') >= 0) return loadUtil(path.join(ROOT, 'utils/auth.js'));
      if (p.indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      if (p.indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (p.indexOf('activity-api') >= 0) {
        return {
          getLocalApprovedActivities: () => [],
          getCachedActivities: () => null,
          fetchApprovedActivities: () => Promise.resolve({ ok: false }),
          filterHomeRecommended: (list) => (list || []).filter((a) => a && a.reviewStatus === 'approved' && a.pricingType === 'free' && !a.pricingThemeId),
        };
      }
      if (p.indexOf('baby-api') >= 0) return { fetchBaby: () => Promise.resolve({ ok: false }) };
      if (p.indexOf('records-api') >= 0) return { createActivitySession: () => Promise.resolve({ ok: false }) };
      if (p.indexOf('play-timer') >= 0) return { restore: () => ({ ok: false }), start: () => {}, attachSession: () => {}, finish: () => ({ ok: false }), clear: () => {} };
      if (p.indexOf('play-duration') >= 0) return { minutesFromSeconds: () => 0 };
      if (p.indexOf('vip-modal-page') >= 0) {
        return { open: () => {}, close: () => {}, hideTabBar: () => {}, showTabBar: () => {}, forceCloseOnPageHide: () => {} };
      }
      if (p.indexOf('activity-cover') >= 0) return { resolveCoverUrl: () => '' };
      if (p.indexOf('activity-share') >= 0) {
        return { parseShareQuery: () => ({ activityId: '', inviteCode: '' }), buildActivityShareContent: () => ({ title: '', path: '' }) };
      }
      if (p.indexOf('invite-store') >= 0) return { stageCode: () => false };
      if (p.indexOf('invite-api') >= 0) return { fetchInviteInfo: () => Promise.resolve({ ok: false }) };
      if (p.indexOf('invite-flow') >= 0) return { tryAutoBind: () => Promise.resolve(false) };
      throw new Error('意外的 require: ' + p);
    },
    Page: (d) => { def = d; },
    wx, console, setTimeout, clearTimeout, Promise,
  };
  vm.runInNewContext(INDEX_JS, sandbox, { filename: 'index.js' });
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return { page, calls };
}

/* -------------------- 1. 文案微调 -------------------- */

test('文案：误导性「全部活动」改为「会员专享活动」，只改实际存在的一处', () => {
  assert.ok(PROFILE_WXML.includes('会员畅玩会员专享活动'), '会员卡片新文案就位');
  assert.ok(!PROFILE_WXML.includes('会员畅玩全部活动'), '旧误导文案已移除');
  assert.equal((PROFILE_WXML.match(/全部活动/g) || []).length, 0, '个人中心不再出现「全部活动」');
  // 未对无关区域做批量替换：邀请规则、权益说明原有语句保持原样
  assert.ok(PROFILE_WXML.includes('有效期内不限次畅玩全月龄会员活动与专属玩法，新增活动自动解锁。'));
  assert.ok(PROFILE_WXML.includes('到期后恢复普通权限'));
});

test('文案：权益说明底部新增付费专题脚注，且与后端 theme 权益规则一致', () => {
  assert.ok(
    PROFILE_WXML.includes('* 独立付费专题需单独解锁，不包含在常规会员权益内'),
    '脚注文案完整存在'
  );
  const backendPricing = fs.readFileSync(
    path.join(ROOT, '..', 'backend/src/lib/activity-pricing.ts'), 'utf8'
  );
  assert.ok(backendPricing.includes('会员身份不能替代购买'), '后端仍规定付费专题需单独解锁');
  assert.ok(backendPricing.includes('THEME_PURCHASE_REQUIRED'), '后端专题权益判断保留');
});

/* -------------------- 2. 个人中心会员卡片双态 -------------------- */

test('卡片：双态 class 与有效期行仅由服务端 hasMembership 驱动', () => {
  assert.ok(PROFILE_WXML.includes("class=\"warm-card rights-card {{hasMembership ? 'rights-card-vip' : ''}}\""), '卡片按 hasMembership 切换样式');
  assert.ok(PROFILE_WXML.includes('<view class="rights-validity" wx:if="{{hasMembership}}">{{memberValidityText}}</view>'), '有效期行仅有效会员渲染');
  assert.ok(PROFILE_WXSS.includes('.rights-card-vip') && PROFILE_WXSS.includes('linear-gradient'), '暖香槟金渐变样式存在');
  assert.ok(PROFILE_WXSS.includes('.rights-validity'), '有效期行样式存在');
  // 不改变卡片尺寸/结构：普通卡片基类仍在，无新增弹窗/动画
  assert.ok(PROFILE_WXSS.includes('.rights-card {') && PROFILE_WXSS.includes('border-radius: 36rpx'), '原有卡片样式保留');
  assert.ok(!PROFILE_WXML.includes('rights-card-animate'), '未引入复杂动画');
});

test('普通用户：奶油白卡片态，无有效期行', async () => {
  const { page } = loadProfile({
    status: { ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, false);
  assert.equal(page.data.memberValidityText, '');
  assert.equal(page.data.memberState, 'free');
});

test('有效会员（购买）：暖金卡片 + 正确有效期与剩余天数', async () => {
  const expiry = new Date(Date.now() + 30 * 86400000).toISOString();
  const { page } = loadProfile({
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 30 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, true);
  assert.equal(
    page.data.memberValidityText,
    '有效期至 ' + localDate(expiry) + '（剩余 30 天）'
  );
  assert.equal(page.data.memberState, 'active');
});

test('邀请奖励会员：与购买会员同一套展示，不区分来源', async () => {
  const expiry = new Date(Date.now() + 3 * 86400000).toISOString();
  const inviteStatus = {
    ok: true,
    data: { hasMembership: true, expiresAt: expiry, remainingDays: 3, source: 'invite_reward' },
  };
  const { page } = loadProfile({ status: inviteStatus });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, true);
  assert.equal(page.data.memberValidityText, '有效期至 ' + localDate(expiry) + '（剩余 3 天）');
  assert.equal(page.data.memberState, 'active');
  assert.ok(!('memberSource' in page.data), '展示层不区分会员来源');
});

test('当天到期：服务端判有效且 remainingDays=1，与后端口径一致', async () => {
  const expiry = new Date(Date.now() + 2 * 3600000).toISOString();
  const { page } = loadProfile({
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 1 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, true, '当天到期仍按服务端判定为有效');
  assert.ok(page.data.memberValidityText.endsWith('（剩余 1 天）'), '剩余天数直接取服务端值，不本地重算');
});

test('会员过期：恢复普通卡片，有效期行清空', async () => {
  const past = new Date(Date.now() - 3 * 86400000).toISOString();
  const { page } = loadProfile({
    storageSeed: { pm_member_expiry_by_scope: { ['u:' + 'u-member']: past, guest: past } },
    status: { ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, false);
  assert.equal(page.data.memberValidityText, '');
  assert.equal(page.data.memberState, 'expired');
});

test('退出登录：会员展示位立即回落普通态', async () => {
  const expiry = new Date(Date.now() + 7 * 86400000).toISOString();
  const { page } = loadProfile({
    confirmLogout: true,
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 7 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, true);
  page.handleLogout();
  assert.equal(page.data.hasMembership, false);
  assert.equal(page.data.memberValidityText, '');
});

/* -------------------- 3. 首页 VIP 小徽章 -------------------- */

test('首页：徽章仅在问候语旁新增，结构最小且点击回个人中心', () => {
  assert.ok(INDEX_WXML.includes('<view class="vip-badge" wx:if="{{hasMembership}}" bindtap="goToProfile">'), '徽章节点与门控正确');
  assert.ok(INDEX_WXML.includes('♛ VIP'), '胶囊文案正确');
  assert.ok(INDEX_WXSS.includes('.vip-badge') && INDEX_WXSS.includes('linear-gradient'), '暖金色胶囊样式存在');
  assert.ok(INDEX_JS.includes("wx.switchTab({ url: '/pages/profile/profile' })"), '点击跳转现有个人中心 Tab');
  assert.ok(!INDEX_WXML.includes('vip-banner'), '未增加推销横幅');
});

test('首页有效会员：徽章显示；普通用户：不显示', async () => {
  const expiry = new Date(Date.now() + 5 * 86400000).toISOString();
  const active = loadIndex({
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 5 } },
  });
  active.page.initHomeData();
  await flush();
  assert.equal(active.page.data.hasMembership, true, '有效会员出现徽章');

  const free = loadIndex({
    status: { ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } },
  });
  free.page.initHomeData();
  await flush();
  assert.equal(free.page.data.hasMembership, false, '非会员不显示徽章');
});

test('首页游客：不查询会员状态、不显示徽章、不触发静默登录', async () => {
  const { page, calls } = loadIndex({ guest: true });
  page.initHomeData();
  await flush();
  assert.equal(calls.statusCalls, 0, '游客不请求会员状态');
  assert.equal(page.data.hasMembership, false, '游客无徽章');
});

test('首页会员过期：onShow 重查后徽章自动消失', async () => {
  const expiry = new Date(Date.now() + 86400000).toISOString();
  const { page } = loadIndex({
    status: (() => {
      let first = true;
      return () => {
        const active = first;
        first = false;
        return active
          ? { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 1 } }
          : { ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } };
      };
    })(),
  });
  page.initHomeData();
  await flush();
  assert.equal(page.data.hasMembership, true);
  page.initHomeData();
  await flush();
  assert.equal(page.data.hasMembership, false, '过期后徽章回落');
});

test('首页点击徽章：进入个人中心', () => {
  const { page, calls } = loadIndex();
  page.goToProfile();
  assert.deepEqual(calls.switchTab, ['/pages/profile/profile']);
});

test('首页购买成功：刷新会员徽章', async () => {
  const expiry = new Date(Date.now() + 30 * 86400000).toISOString();
  const { page } = loadIndex({
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 30 } },
  });
  await page.refreshMembershipStatus();
  await flush();
  assert.equal(page.data.hasMembership, true);
});

/* -------------------- 4. 原有逻辑未受影响 -------------------- */

test('每日推荐仍为动态免费候选池，无写死 ID', () => {
  assert.ok(INDEX_JS.includes('activityApi.filterHomeRecommended(rawList)'), '仍按动态规则过滤');
  assert.ok(INDEX_JS.includes('const currentActivity = list[0] || null;'), '主推仍取候选池首条');
  assert.ok(INDEX_JS.includes('const backupActivities = list.slice(1, 4);'), '备选仍动态切片');
  assert.ok(!/act-\d+/.test(INDEX_JS), '首页推荐逻辑不得写死活动 ID');
  assert.ok(INDEX_WXML.includes('今天暂时没有推荐的免费活动'), '空状态保留');
});

test('会员购买与付费专题解锁逻辑未被修改', () => {
  assert.ok(INDEX_JS.includes('openVipModal') && INDEX_JS.includes('vipModalPage.open'), '购买弹窗入口保留');
  assert.ok(INDEX_JS.includes('THEME_PURCHASE_REQUIRED'), '付费专题解锁判断保留');
  assert.ok(PROFILE_JS.includes('vipModalPage.open(this)'), '个人中心购买入口保留');
  assert.ok(VIP_MODAL_JS.includes('payApi') || VIP_MODAL_JS.includes('pay-api'), '购买仍走统一 vip-modal');
  assert.ok(PROFILE_JS.indexOf('createOrder') === -1, '个人中心仍不直接下单');
});

test('真机截图场景：7 天会员的有效期日期与剩余天数同源，前端不重算', async () => {
  const expiry = new Date(Date.now() + 7 * 86400000).toISOString();
  const { page } = loadProfile({
    status: { ok: true, data: { hasMembership: true, expiresAt: expiry, remainingDays: 7 } },
  });
  await page.refreshMembership();
  await flush();
  assert.equal(page.data.hasMembership, true);
  assert.equal(
    page.data.memberValidityText,
    '有效期至 ' + localDate(expiry) + '（剩余 7 天）',
    '日期取服务端 expiresAt 格式化，天数直取服务端 remainingDays'
  );
  assert.ok(!('memberRemainingDays' in page.data), '前端不另存本地计算天数');
});
