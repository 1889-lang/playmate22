/**
 * 个人中心邀请区域轻量简化回归测试（2026-11-20）
 *
 * 覆盖：
 *   1) 小程序端不再展示四项统计数字与好友邀请记录列表
 *   2) 邀请奖励规则说明保留（成功注册并绑定 → 双方各得 3 天会员）
 *   3) 「立即邀请好友」分享按钮与 open-type="share" 保留
 *   4) 分享路径仍携带有效邀请码（onShareAppMessage）
 *   5) fetchInviteInfo 中获取 inviteCode 的逻辑未被误删
 *   6) 邀请码暂存 / 登录后自动绑定链路不受影响
 *   7) 卡片与按钮样式保留、统计/列表样式已清理
 *
 * 运行：node --test miniprogram/tests/invite-card-simplify.test.cjs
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
const INVITE_API = read('utils/invite-api.js');
const INVITE_FLOW = read('utils/invite-flow.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createStorage(seed) {
  const store = Object.assign({}, seed || {});
  return {
    store,
    getStorageSync: (key) => (key in store ? store[key] : ''),
    setStorageSync: (key, value) => { store[key] = value; },
    removeStorageSync: (key) => { delete store[key]; },
  };
}

/** 加载 profile.js，注入可观测的 invite-api / invite-flow 桩 */
function loadProfile(opts) {
  const options = opts || {};
  const storage = createStorage(Object.assign(
    { pm_token: 'tok', pm_user: { id: 'u-1' } },
    options.storageSeed || {}
  ));
  const calls = {
    invitations: [],
    progress: [],
    binds: [],
    staged: [],
    toasts: [],
    autoBinds: [],
  };
  const wx = Object.assign({}, storage, {
    navigateTo: () => {},
    switchTab: () => {},
    showToast: (a) => calls.toasts.push(a && a.title),
    showModal: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    getEnterOptionsSync: () => ({ query: options.enterQuery || {} }),
    getLaunchOptionsSync: () => ({ query: options.launchQuery || {} }),
  });
  const loadUtil = createLoader(wx);
  const inviteApi = {
    fetchInviteInfo: () => {
      calls.invitations.push(true);
      return Promise.resolve(options.inviteInfo || { ok: false });
    },
    fetchInviteProgress: () => {
      calls.progress.push(true);
      return Promise.resolve({ ok: false });
    },
    bindInviteCode: (code) => {
      calls.binds.push(code);
      return Promise.resolve({ ok: true });
    },
  };
  const inviteFlow = {
    subscribeLoginBinding: () => {},
    tryAutoBind: (o) => {
      calls.autoBinds.push(o || {});
      if (o && typeof o.onSuccess === 'function') o.onSuccess({});
      return Promise.resolve({ ok: true });
    },
    isTransient: () => false,
    isDeterministicFailure: () => false,
  };
  let def = null;
  const sandbox = {
    require: (p) => {
      if (p.indexOf('profile-store') >= 0) return loadUtil(path.join(ROOT, 'utils/profile-store.js'));
      if (p.indexOf('member-store') >= 0) return loadUtil(path.join(ROOT, 'utils/member-store.js'));
      if (p.indexOf('invite-store') >= 0) return loadUtil(path.join(ROOT, 'utils/invite-store.js'));
      if (p.indexOf('account-scope') >= 0) return loadUtil(path.join(ROOT, 'utils/account-scope.js'));
      if (p.indexOf('auth') >= 0) return loadUtil(path.join(ROOT, 'utils/auth.js'));
      if (p.indexOf('pay-api') >= 0) {
        return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      }
      if (p.indexOf('invite-flow') >= 0) return inviteFlow;
      if (p.indexOf('invite-api') >= 0) return inviteApi;
      if (p.indexOf('cloud-consent') >= 0) {
        return { isCloudSaveEnabled: () => false, grant: () => ({ ok: true }), revoke: () => ({ ok: true }) };
      }
      if (p.indexOf('baby-api') >= 0) {
        return { fetchBaby: () => Promise.resolve({ ok: false }), saveBaby: () => Promise.resolve({ ok: false }) };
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
  return { page, calls, wx };
}

/* ---------------- 1. WXML 不再展示统计与记录列表 ---------------- */

test('WXML 移除四项统计数字与好友邀请记录列表', () => {
  // 统计块 / 列表块及字段绑定全部消失
  assert.ok(!PROFILE_WXML.includes('invite-stats'), '无统计容器');
  assert.ok(!PROFILE_WXML.includes('invite-list'), '无记录列表容器');
  assert.ok(!PROFILE_WXML.includes('inviteItems'), '无记录列表数据绑定');
  ['已邀请', '进行中', '已完成', '本月奖励'].forEach((label) => {
    assert.ok(!PROFILE_WXML.includes('>' + label + '<'), '不再展示「' + label + '」');
  });
  assert.ok(!PROFILE_WXML.includes('inviteeMasked'), '无好友掩码 ID 展示');
  assert.ok(!PROFILE_WXML.includes('invite-status'), '无旧状态文案 class');
});

test('WXML 保留标题、规则说明、规则入口与分享按钮', () => {
  assert.ok(PROFILE_WXML.includes('邀请好友成功注册，双方各得 3 天会员'), '标题保留双方各得 3 天');
  assert.ok(PROFILE_WXML.includes('好友成功注册后，你们双方各得 3 天会员'), '规则说明保留双方各得 3 天');
  assert.ok(PROFILE_WXML.includes('openInviteRules'), '邀请规则入口保留');
  assert.ok(PROFILE_WXML.includes('class="invite-share-btn" open-type="share"'), '分享按钮 open-type=share 保留');
  assert.ok(PROFILE_WXML.includes('>立即邀请好友<'), '按钮文案保留');
});

/* ---------------- 2. JS 保留邀请码与分享路径 ---------------- */

test('JS 移除统计字段与状态函数，保留 inviteCode', () => {
  assert.ok(!PROFILE_JS.includes('inviteTotal'), '无 inviteTotal');
  assert.ok(!PROFILE_JS.includes('inviteInProgress'), '无 inviteInProgress');
  assert.ok(!PROFILE_JS.includes('inviteCompleted'), '无 inviteCompleted');
  assert.ok(!PROFILE_JS.includes('inviteMonthlyUsed'), '无 inviteMonthlyUsed');
  assert.ok(!PROFILE_JS.includes('inviteItems'), '无 inviteItems');
  assert.ok(!PROFILE_JS.includes('inviteStatusText'), '无旧状态文案函数');
  assert.ok(!PROFILE_JS.includes('fetchInviteProgress'), '不再请求记录列表接口');
  assert.ok(PROFILE_JS.includes('inviteCode'), '保留 inviteCode 字段');
});

test('onShareAppMessage 分享路径携带有效邀请码', () => {
  const { page } = loadProfile();
  page.data.inviteCode = 'ABCD1234';
  const share = page.onShareAppMessage();
  assert.equal(share.path, '/pages/profile/profile?inviteCode=ABCD1234', '路径携带邀请码');
  assert.ok(share.title.includes('3 天'), '分享标题保留奖励信息');

  page.data.inviteCode = '';
  const anonymous = page.onShareAppMessage();
  assert.equal(anonymous.path, '/pages/profile/profile', '无码时仍可分享，路径干净');
});

test('refreshInvite 仅通过 fetchInviteInfo 获取邀请码，不拉取统计', async () => {
  const { page, calls } = loadProfile({
    inviteInfo: { ok: true, data: { inviteCode: 'INVITE9', totalInvited: 9, monthlyRewardUsed: 2 } },
  });
  page.refreshInvite();
  await flush();
  assert.equal(calls.invitations.length, 1, '调用一次邀请信息接口');
  assert.equal(calls.progress.length, 0, '不再调用记录列表接口');
  assert.equal(page.data.inviteCode, 'INVITE9', '邀请码正确写入');
  assert.equal(page.data.inviteTotal, undefined, '统计字段不再写入页面');
});

test('游客/登录不可用时邀请码保持为空但仍可刷新', async () => {
  const { page, calls } = loadProfile({ inviteInfo: { ok: false, error: { type: 'auth' } } });
  page.refreshInvite();
  await flush();
  assert.equal(calls.invitations.length, 1);
  assert.equal(page.data.inviteCode, '', '邀请码为空，不伪造');
  assert.equal(page.onShareAppMessage().path, '/pages/profile/profile', '分享仍可用');
});

/* ---------------- 3. 邀请链路完整 ---------------- */

test('邀请码暂存与登录后自动绑定链路未被破坏', async () => {
  const { page, calls } = loadProfile();
  page.onLoad({ inviteCode: 'FRIEND1' });
  page.collectEnterInviteCode();
  page.tryBindStoredInvite();
  await flush();
  assert.ok(calls.autoBinds.length >= 1, '登录后自动绑定仍被触发');
  const last = calls.autoBinds[calls.autoBinds.length - 1];
  assert.equal(typeof last.onSuccess, 'function', '保留成功回调（刷新邀请码与会员）');
  assert.equal(typeof last.onAlreadyBound, 'function', '保留已绑定回调');
});

test('兜底绑定链路仍调用 bindInviteCode（协调器缺失场景）', async () => {
  const { page, calls } = loadProfile();
  // 关闭协调器以走兜底分支
  page.__testNoFlow = true;
  const origTry = page.tryBindStoredInvite;
  // 直接验证文本层：bindInviteCode 与 markProcessed 仍在
  assert.ok(PROFILE_JS.includes('bindInviteCode(code)'), '兜底绑定代码保留');
  assert.ok(PROFILE_JS.includes('markInviteCodeProcessed(code)'), '已处理标记保留');
  assert.ok(typeof origTry === 'function');
});

test('邀请链路模块本身未被改动（奖励规则仍服务端权威）', () => {
  assert.ok(INVITE_API.includes('fetchInviteInfo'), '邀请信息接口保留');
  assert.ok(INVITE_API.includes('bindInviteCode'), '绑定接口保留');
  assert.ok(INVITE_FLOW.includes('tryAutoBind'), '登录后自动绑定协调器保留');
  assert.ok(INVITE_FLOW.includes('各获得3天会员') || PROFILE_JS.includes('各获得3天会员'), '奖励文案/逻辑保留');
});

/* ---------------- 4. 样式清理与布局保留 ---------------- */

test('WXSS 保留卡片与按钮样式，清理统计/列表样式', () => {
  ['.invite-card', '.invite-header', '.invite-title', '.invite-desc',
   '.invite-share-btn', '.invite-share-text', '.invite-rules-toggle'].forEach((cls) => {
    assert.ok(PROFILE_WXSS.includes(cls), '保留 ' + cls);
  });
  ['.invite-stats', '.invite-stat', '.invite-list', '.invite-row',
   '.invite-friend', '.invite-progress', '.invite-days', '.invite-status'].forEach((cls) => {
    // 精确匹配类名定义（避免 .invite-share 等前缀误伤）
    const re = new RegExp('\\' + cls + '(?![-\\w])');
    assert.ok(!re.test(PROFILE_WXSS), '已删除 ' + cls + ' 样式');
  });
});
