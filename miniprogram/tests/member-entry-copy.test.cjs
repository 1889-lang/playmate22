/**
 * 会员中心入口文案与状态联动回归测试（不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/member-entry-copy.test.cjs
 *
 * 覆盖需求 8 条：
 *   1) 非会员 → 开通会员
 *   2) 当前有效会员 → 续费会员
 *   3) 剩余 1 天 → 续费会员
 *   4) 已过期（曾开通）→ 重新开通会员
 *   5) 状态刷新后入口文案同步更新
 *   6) 三种状态点击都走原有会员页
 *   7) 续费沿用原有顺延链路（profile 不下单、仍由会员页 purchase）
 *   8) 会员中心不再出现旧的主题付费/永久解锁文案
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROFILE_JS = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.js'), 'utf8');
const PROFILE_WXML = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.wxml'), 'utf8');
const MEMBERSHIP_WXML = fs.readFileSync(path.join(ROOT, 'pages/membership/membership.wxml'), 'utf8');
const MEMBERSHIP_JS = fs.readFileSync(path.join(ROOT, 'pages/membership/membership.js'), 'utf8');
const PAY_API_JS = fs.readFileSync(path.join(ROOT, 'utils/pay-api.js'), 'utf8');

const TEXT_ACTIVE = '续费会员 · 延长全月龄畅玩权益';
const TEXT_EXPIRED = '重新开通会员 · 解锁全月龄全部活动';
const TEXT_FREE = '开通会员 · 解锁全月龄全部活动';
const EXPIRY_KEY = 'pm_member_expiry_by_scope';
const GUEST_SCOPE = 'guest';
/** 会员到期时间按账号分区存储；本文件均为未登录（guest）场景 */
const expirySeed = (value) => ({ [EXPIRY_KEY]: { [GUEST_SCOPE]: value } });

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createStorage(initial) {
  const store = Object.assign({}, initial || {});
  return {
    store,
    getStorageSync: (key) => (key in store ? store[key] : ''),
    setStorageSync: (key, value) => {
      store[key] = value;
    },
    removeStorageSync: (key) => {
      delete store[key];
    },
  };
}

/** 加载 profile.js：network 模块全部桩掉，Page() 捕获页面定义 */
function loadProfilePage(opts) {
  const options = opts || {};
  const storage = options.storage || createStorage();
  const statuses = (options.statuses || []).slice();
  const calls = { nav: [], purchase: 0, modal: [] };

  const wx = {
    getStorageSync: storage.getStorageSync,
    setStorageSync: storage.setStorageSync,
    removeStorageSync: storage.removeStorageSync,
    navigateTo: (args) => calls.nav.push(args && args.url),
    showToast: () => {},
    showModal: (args) => calls.modal.push(args),
    getEnterOptionsSync: () => ({ query: {} }),
    getLaunchOptionsSync: () => ({ query: {} }),
  };

  const payApi = {
    fetchMembershipStatus: () => {
      const next = statuses.length ? statuses.shift() : { ok: false, data: null };
      return Promise.resolve(typeof next === 'function' ? next() : next);
    },
    purchase: () => {
      calls.purchase += 1;
      return Promise.resolve({ ok: true });
    },
  };

  // 档案/会员/邀请存储用真实实现，保证测试覆盖真实的账号分区语义
  const loadUtil = createLoader(wx);

  let pageDef = null;
  const sandbox = {
    require: (p) => {
      if (p.indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (p.indexOf('member-store') >= 0) return loadUtil(path.join(ROOT, 'utils/member-store.js'));
      if (p.indexOf('invite-store') >= 0) return loadUtil(path.join(ROOT, 'utils/invite-store.js'));
      if (p.indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      // profile.js 新增云端保存授权开关；此处不测授权逻辑，返回默认未授权的桩
      if (p.indexOf('cloud-consent') >= 0) return { isCloudSaveEnabled: () => false, getConsent: () => ({ enabled: false, childGuardianAgreed: false }), grant: () => ({ ok: true }), revoke: () => ({ ok: true }) };
      // profile.js 新增登录态守卫，auth 用真实实现
      if (p.indexOf('auth') >= 0) return loadUtil(path.join(ROOT, 'utils/auth.js'));
      if (p.indexOf('pay-api') >= 0) return payApi;
      if (p.indexOf('baby-api') >= 0) {
        return { fetchBaby: () => Promise.resolve({ ok: false }), saveBaby: () => Promise.resolve({ ok: false }) };
      }
      if (p.indexOf('feedback-api') >= 0) return { submitFeedback: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('invite-api') >= 0) {
        return {
          fetchInviteInfo: () => Promise.resolve({ ok: false }),
          fetchInviteProgress: () => Promise.resolve({ ok: false }),
          bindInviteCode: () => Promise.resolve({ ok: false }),
        };
      }
      if (p.indexOf('redeem-api') >= 0) return { redeem: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('vip-modal-page') >= 0) {
        // 数据层行为与 utils/vip-modal-page 一致（TabBar 显隐为 UI 层，桩内不可见）
        return {
          open: (page, extra) => page.setData(Object.assign({}, extra, { isVipModalOpen: true })),
          close: (page, extra) => page.setData(Object.assign({}, extra, { isVipModalOpen: false })),
          hideTabBar: () => {},
          showTabBar: () => {},
          forceCloseOnPageHide: (page) => {
            if (page.data && page.data.isVipModalOpen === true) page.setData({ isVipModalOpen: false });
          },
        };
      }
      throw new Error('意外的 require: ' + p);
    },
    Page: (def) => {
      pageDef = def;
    },
    wx,
    console,
    setTimeout,
    clearTimeout,
  };

  vm.runInNewContext(PROFILE_JS, sandbox, { filename: 'profile.js' });

  const page = {};
  Object.keys(pageDef).forEach((key) => {
    page[key] = pageDef[key];
  });
  page.data = JSON.parse(JSON.stringify(pageDef.data));
  page.setData = function (patch) {
    Object.assign(this.data, patch);
  };

  return { page, calls, storage, statuses };
}

test('1. 非会员显示「开通会员」', async () => {
  const { page } = loadProfilePage({
    statuses: [{ ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } }],
  });
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberState, 'free');
  assert.strictEqual(page.data.memberEntryText, TEXT_FREE);
  assert.strictEqual(page.data.memberStatusText, '免费体验版');
  assert.strictEqual(page.data.hasMembership, false);
});

test('2. 当前有效会员显示「续费会员」', async () => {
  const future = new Date(Date.now() + 30 * 86400000).toISOString();
  const { page, storage } = loadProfilePage({
    statuses: [{ ok: true, data: { hasMembership: true, expiresAt: future, remainingDays: 30 } }],
  });
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberState, 'active');
  assert.strictEqual(page.data.memberEntryText, TEXT_ACTIVE);
  assert.strictEqual(page.data.memberStatusText, '会员剩余 30 天');
  // 服务端到期时间被记录，用于后续区分"曾开通"
  assert.strictEqual(storage.store[EXPIRY_KEY][GUEST_SCOPE], future);
});

test('3. 剩余 1 天的会员显示「续费会员」', async () => {
  const tomorrow = new Date(Date.now() + 86400000).toISOString();
  const { page } = loadProfilePage({
    statuses: [{ ok: true, data: { hasMembership: true, expiresAt: tomorrow, remainingDays: 1 } }],
  });
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberState, 'active');
  assert.strictEqual(page.data.memberEntryText, TEXT_ACTIVE);
  assert.strictEqual(page.data.memberStatusText, '会员剩余 1 天');
});

test('4. 已过期（曾开通）显示「重新开通会员」', async () => {
  const past = new Date(Date.now() - 3 * 86400000).toISOString();
  const { page } = loadProfilePage({
    storage: createStorage(expirySeed(past)),
    // 服务端对失效会员一律返回 hasMembership=false / expiresAt=null
    statuses: [{ ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } }],
  });
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberState, 'expired');
  assert.strictEqual(page.data.memberEntryText, TEXT_EXPIRED);
  // 历史记录不能被当成当前有效会员
  assert.strictEqual(page.data.hasMembership, false);
  assert.strictEqual(page.data.memberStatusText, '免费体验版');
});

test('5. 状态刷新后入口文案同步更新', async () => {
  const future = new Date(Date.now() + 7 * 86400000).toISOString();
  const { page } = loadProfilePage({
    statuses: [
      { ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } },
      { ok: true, data: { hasMembership: true, expiresAt: future, remainingDays: 7 } },
      { ok: false, error: { type: 'network' } },
    ],
  });

  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberEntryText, TEXT_FREE);

  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberEntryText, TEXT_ACTIVE);

  // 请求失败不臆测状态：保持上一次展示
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.memberEntryText, TEXT_ACTIVE);
  assert.strictEqual(page.data.memberStatusText, '会员剩余 7 天');
});

test('6. 三种状态点击入口都打开统一会员购买弹窗', async () => {
  const states = [
    { status: { hasMembership: false, expiresAt: null, remainingDays: 0 } },
    { status: { hasMembership: true, expiresAt: new Date(Date.now() + 86400000).toISOString(), remainingDays: 1 } },
  ];
  for (const item of states) {
    const { page, calls } = loadProfilePage({ statuses: [{ ok: true, data: item.status }] });
    await page.refreshMembership();
    await flush();
    page.openMembership();
    assert.strictEqual(page.data.isVipModalOpen, true, '会员入口应唤起统一购买弹窗');
    assert.deepStrictEqual(calls.nav, [], '入口不再跳转独立会员页');
    page.handleCloseVipModal();
    assert.strictEqual(page.data.isVipModalOpen, false);
  }

  // 过期态（曾开通）
  const expired = loadProfilePage({
    storage: createStorage(expirySeed(new Date(Date.now() - 86400000).toISOString())),
    statuses: [{ ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } }],
  });
  await expired.page.refreshMembership();
  await flush();
  assert.strictEqual(expired.page.data.memberEntryText, TEXT_EXPIRED);
  expired.page.openMembership();
  assert.strictEqual(expired.page.data.isVipModalOpen, true);
});

test('7. 续费沿用原有顺延链路：profile 入口不下单，购买统一由 vip-modal 复用 pay-api', async () => {
  const future = new Date(Date.now() + 86400000).toISOString();
  const { page, calls } = loadProfilePage({
    statuses: [{ ok: true, data: { hasMembership: true, expiresAt: future, remainingDays: 1 } }],
  });
  await page.refreshMembership();
  await flush();
  page.openMembership();

  // 入口不直接下单，也不触碰支付
  assert.strictEqual(calls.purchase, 0);
  assert.strictEqual(PROFILE_JS.indexOf('requestVirtualPayment'), -1);
  assert.strictEqual(PROFILE_JS.indexOf('createOrder'), -1);
  // 购买逻辑统一收敛到 vip-modal 组件（复用 pay-api.purchase，服务端在到期时间上顺延）
  const VIP_MODAL_JS = fs.readFileSync(path.join(ROOT, 'components/vip-modal/vip-modal.js'), 'utf8');
  assert.ok(VIP_MODAL_JS.indexOf("require('../../utils/pay-api')") >= 0, 'vip-modal 应复用 pay-api');
  assert.ok(/payApi\s*\n?\s*\.purchase\(/.test(VIP_MODAL_JS), 'vip-modal 应调用 payApi.purchase');
  // profile 与独立会员页（兼容入口）都注册了统一组件
  const PROFILE_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/profile/profile.json'), 'utf8'));
  const MEMBERSHIP_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'pages/membership/membership.json'), 'utf8'));
  assert.strictEqual(PROFILE_JSON.usingComponents['vip-modal'], '/components/vip-modal/vip-modal');
  assert.strictEqual(MEMBERSHIP_JSON.usingComponents['vip-modal'], '/components/vip-modal/vip-modal');
  // 组件内成功判定以服务端 granted 为准（顺延结果来自服务端，前端不叠加）
  assert.ok(VIP_MODAL_JS.indexOf('granted') >= 0, '开通成功必须以服务端 granted 为准');
  assert.ok(PAY_API_JS.indexOf('pollUntilGranted') >= 0, '支付后查单链路应保持不变');
});

test('8. 会员中心不再出现旧的主题付费文案', async () => {
  const forbidden = ['全部主题', '会员期内自动解锁', '解锁全部会员活动与主题', '全部会员主题', '已上架主题'];
  forbidden.forEach((word) => {
    assert.strictEqual(PROFILE_WXML.indexOf(word), -1, 'profile.wxml 仍含旧文案：' + word);
    assert.strictEqual(MEMBERSHIP_WXML.indexOf(word), -1, 'membership.wxml 仍含旧文案：' + word);
  });

  // 新文案就位
  assert.ok(PROFILE_WXML.indexOf('专属玩法') >= 0);
  assert.ok(PROFILE_WXML.indexOf('会员期内不限次畅玩') >= 0);
  assert.ok(PROFILE_WXML.indexOf('{{memberEntryText}}') >= 0, '入口文案必须绑定动态字段');
  assert.strictEqual(PROFILE_WXML.indexOf('💚 开通会员'), -1, '入口不允许再写死开通文案');
});

test('10. 会员长条左对齐、邀请按钮无重复图标、客服微信号已更新', () => {
  const wxss = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.wxss'), 'utf8');

  // 两条权益长条：图标独立节点 + 文案左对齐 + 右侧箭头保留
  assert.ok(PROFILE_WXML.includes('<text class="banner-icon">💚</text>'), '会员长条图标独立渲染');
  assert.ok(PROFILE_WXML.includes('<text class="banner-icon">🔑</text>'), '兑换码长条图标独立渲染');
  assert.ok(/\.rights-banner\s*\{[^}]*display:\s*flex/.test(wxss), '长条保持 flex 布局');
  assert.ok(/\.rights-banner\s*\{[^}]*align-items:\s*center/.test(wxss), '图标与文案垂直居中对齐');
  assert.ok(/\.banner-text\s*\{[^}]*text-align:\s*left/.test(wxss), '文案必须左对齐，不再居中偏移');
  assert.ok(/\.banner-arrow\s*\{[^}]*flex-shrink:\s*0/.test(wxss), '右侧箭头固定不被压缩');
  assert.ok(PROFILE_WXML.indexOf('<text class="banner-arrow">›</text>') >= 0, '箭头保留');

  // 邀请按钮：只保留操作型文案，奖励规则仍由标题/说明/规则弹窗表达，按钮不重复
  assert.ok(PROFILE_WXML.indexOf('🎁 立即邀请好友') === -1, '绿色按钮不得重复礼物图标');
  assert.ok(PROFILE_WXML.indexOf('>立即邀请好友<') >= 0, '按钮显示操作型文案「立即邀请好友」');

  // 客服微信号
  assert.ok(PROFILE_JS.includes("data: 'HiChengchen01'"), '复制微信必须使用新微信号');
  assert.ok(PROFILE_JS.indexOf('wanbandaili_helper') === -1, '不得残留旧微信号');
  assert.ok(PROFILE_JS.indexOf('wx.setClipboardData') >= 0, '复制能力保留');
  assert.ok(PROFILE_JS.indexOf("title: '微信号已复制'") >= 0, '复制成功提示保留');
});
test('9. 入口状态判定是纯函数，不依赖本地会员有效标记', async () => {
  const { page } = loadProfilePage({
    // 本地残留旧标记也不能影响判定
    storage: createStorage({ isVip: true, memberStatus: 'active' }),
    statuses: [{ ok: true, data: { hasMembership: false, expiresAt: null, remainingDays: 0 } }],
  });
  await page.refreshMembership();
  await flush();
  assert.strictEqual(page.data.hasMembership, false);
  assert.strictEqual(page.data.memberEntryText, TEXT_FREE);
});
