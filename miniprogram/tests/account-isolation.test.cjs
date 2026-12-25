/**
 * 账号隔离专项测试（2026-11-18）
 *
 * 覆盖需求：
 *   1) 旧版 legacy 缓存无账号归属，禁止自动继承月龄（仅明确确认后才可迁移）
 *   2) 身份只认有效登录态 userId；未登录只读 guest 分区；pm_active_uid 不作凭据
 *   3) 成长足迹跨账号上传隔离（游客记录 / 归属未知旧记录 / 其他账号记录都不上传）
 *   4) 邀请码不跨账号自动绑定（旧遗留、换账号、旧全局键都不得使用）
 *   5) 会员到期缓存按 userId 隔离，旧全局键不带给新账号
 *   6) 账号 A/B 切换、登出、重新登录、游客态、月龄保留
 *   7) 异步请求返回时账号已切换 → 结果丢弃，不写入新账号分区
 *   8) handleReset 不调用 clearStorageSync，不误删其他账号数据 / 足迹 / 登录态
 *
 * 运行：node --test miniprogram/tests/account-isolation.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const PROFILE_JS = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.js'), 'utf8');

const PROFILE_SCOPE_KEY = 'baby_profile_by_scope';
const MEMBER_SCOPE_KEY = 'pm_member_expiry_by_scope';
const INVITE_PENDING_KEY = 'pm_invite_code_by_scope';
const INVITE_DONE_KEY = 'pm_invite_done_code_by_scope';
const LEGACY_PROFILE_KEY = 'baby_profile';
const LEGACY_MEMBER_KEY = 'pm_member_expiry_at';
const LEGACY_INVITE_KEY = 'pm_invite_code';
const LEGACY_INVITE_DONE_KEY = 'pm_invite_done_code';
const FOOTPRINTS_KEY = 'companion_footprints';

const flush = () => new Promise((resolve) => setImmediate(resolve));

/* ---------------- 环境 ---------------- */

function createEnv() {
  const storage = new Map();
  const flags = { clearStorageCalled: false };
  const toasts = [];
  const modals = [];

  const wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => { storage.set(k, v); },
    removeStorageSync: (k) => { storage.delete(k); },
    clearStorageSync: () => {
      flags.clearStorageCalled = true;
      storage.clear();
    },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    base64ToArrayBuffer: (b64) => {
      const buf = Buffer.from(b64, 'base64');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    showToast: (opt) => toasts.push(opt && opt.title),
    showModal: (opt) => modals.push(opt),
    showLoading: () => {},
    hideLoading: () => {},
    getEnterOptionsSync: () => ({ query: {} }),
    getLaunchOptionsSync: () => ({ query: {} }),
    switchTab: () => {},
  };

  const load = createLoader(wx);
  const utils = {
    auth: load(path.join(ROOT, 'utils/auth.js')),
    scope: load(path.join(ROOT, 'utils/account-scope.js')),
    profileStore: load(path.join(ROOT, 'utils/profile-store.js')),
    memberStore: load(path.join(ROOT, 'utils/member-store.js')),
    inviteStore: load(path.join(ROOT, 'utils/invite-store.js')),
    storage: load(path.join(ROOT, 'utils/storage.js')),
    recordsApi: load(path.join(ROOT, 'utils/records-api.js')),
    cloudConsent: load(path.join(ROOT, 'utils/cloud-consent.js')),
  };

  function login(userId) {
    storage.set('pm_token', makeToken(Math.floor(Date.now() / 1000) + 3600));
    storage.set('pm_user', { id: userId });
  }
  function loginWithToken(token, userId) {
    storage.set('pm_token', token);
    if (userId) storage.set('pm_user', { id: userId });
  }
  function logout() {
    storage.delete('pm_token');
    storage.delete('pm_user');
  }

  return { storage, flags, toasts, modals, wx, load, utils, login, loginWithToken, logout };
}

function makeToken(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return header + '.' + payload + '.sig';
}

/* ---------------- 档案页加载器 ---------------- */

function loadProfilePage(env, options) {
  const opts = options || {};
  const calls = { bind: [], saveBaby: [] };

  const babyApi = {
    fetchBaby: () => (typeof opts.babyFn === 'function' ? opts.babyFn() : Promise.resolve({ ok: false, data: null })),
    saveBaby: (patch) => {
      calls.saveBaby.push(patch);
      return Promise.resolve({ ok: true, data: { baby: null } });
    },
  };

  const inviteApi = {
    fetchInviteInfo: () => Promise.resolve({ ok: false, error: { type: 'auth' } }),
    fetchInviteProgress: () => Promise.resolve({ ok: false, error: { type: 'auth' } }),
    bindInviteCode: (code) => {
      calls.bind.push(code);
      return Promise.resolve(opts.bindResult || { ok: true, data: {} });
    },
  };

  let pageDef = null;
  const sandbox = {
    require: (p) => {
      if (p.indexOf('baby-api') >= 0) return babyApi;
      if (p.indexOf('feedback-api') >= 0) return { submitFeedback: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('invite-api') >= 0) return inviteApi;
      if (p.indexOf('pay-api') >= 0) return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      if (p.indexOf('redeem-api') >= 0) return { redeem: () => Promise.resolve({ ok: true }) };
      if (p.indexOf('vip-modal-page') >= 0) {
        return {
          open: (page) => page.setData({ isVipModalOpen: true }),
          close: (page) => page.setData({ isVipModalOpen: false }),
          hideTabBar: () => {},
          showTabBar: () => {},
          forceCloseOnPageHide: () => {},
        };
      }
      if (p.indexOf('profile-store') >= 0) return env.utils.profileStore;
      if (p.indexOf('member-store') >= 0) return env.utils.memberStore;
      if (p.indexOf('invite-store') >= 0) return env.utils.inviteStore;
      if (p.indexOf('account-scope') >= 0) return env.utils.scope;
      if (p.indexOf('cloud-consent') >= 0) return env.utils.cloudConsent;
      if (p.indexOf('/auth') >= 0 || p === '../../utils/auth') return env.utils.auth;
      throw new Error('意外的 require: ' + p);
    },
    Page: (def) => { pageDef = def; },
    wx: env.wx,
    console,
    setTimeout,
    clearTimeout,
    Promise,
  };
  vm.runInNewContext(PROFILE_JS, sandbox, { filename: 'profile.js' });

  const page = {};
  Object.keys(pageDef).forEach((key) => { page[key] = pageDef[key]; });
  page.data = JSON.parse(JSON.stringify(pageDef.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return { page, calls };
}

/* ================= 1. 身份识别 ================= */

test('身份-1：未登录 → guest；登录 A → u:A；登出 → 回到 guest', () => {
  const env = createEnv();
  const { auth, scope } = env.utils;

  assert.strictEqual(scope.getScope(), 'guest', '无登录态必须是 guest 分区');
  assert.deepStrictEqual(auth.getSession(), { loggedIn: false, userId: '', reason: 'no-token' });

  env.login('user-a');
  assert.strictEqual(auth.getSession().loggedIn, true);
  assert.strictEqual(auth.getSession().userId, 'user-a');
  assert.strictEqual(scope.getScope(), 'u:user-a');

  env.logout();
  assert.strictEqual(scope.getScope(), 'guest', '登出后只能读 guest');
});

test('身份-2：token 已过期 → 视为未登录（只读 guest）', () => {
  const env = createEnv();
  const expired = makeToken(Math.floor(Date.now() / 1000) - 3600);
  env.loginWithToken(expired, 'user-a');

  const session = env.utils.auth.getSession();
  assert.strictEqual(session.loggedIn, false);
  assert.strictEqual(session.reason, 'expired');
  assert.strictEqual(env.utils.scope.getScope(), 'guest', '过期 token 不得读取账号分区');
});

test('身份-3：有 token 但拿不到 userId → 视为未登录，不猜测账号', () => {
  const env = createEnv();
  env.loginWithToken(makeToken(Math.floor(Date.now() / 1000) + 3600), '');
  const session = env.utils.auth.getSession();
  assert.strictEqual(session.loggedIn, false);
  assert.strictEqual(session.reason, 'no-user');
  assert.strictEqual(env.utils.scope.getScope(), 'guest');
});

test('身份-4：pm_active_uid 只是历史记录，不参与身份判断', () => {
  const env = createEnv();
  env.storage.set('pm_active_uid', 'user-a');
  assert.strictEqual(env.utils.scope.getScope(), 'guest', '只有 pm_active_uid 时必须按游客处理');

  env.login('user-b');
  assert.strictEqual(env.utils.scope.getScope(), 'u:user-b', '身份以登录态 userId 为准，与历史键无关');
});

/* ================= 2. 档案分区 ================= */

test('档案-1：A/B 分区互不可见，各自月龄独立', () => {
  const env = createEnv();
  const store = env.utils.profileStore;

  env.login('user-a');
  store.saveProfile({ name: '宝宝A', currentMonths: 9 });

  env.login('user-b');
  assert.strictEqual(store.getProfile(), null, 'B 不得读到 A 的档案');
  store.saveProfile({ name: '宝宝B', currentMonths: 20 });
  assert.deepStrictEqual(
    { name: store.getProfile().name, months: store.getProfile().currentMonths },
    { name: '宝宝B', months: 20 },
  );

  env.login('user-a');
  assert.deepStrictEqual(
    { name: store.getProfile().name, months: store.getProfile().currentMonths },
    { name: '宝宝A', months: 9 },
    'A 重新登录后月龄保留',
  );
});

test('档案-2：登出后只读 guest，不读上一个账号分区', () => {
  const env = createEnv();
  env.login('user-a');
  env.utils.profileStore.saveProfile({ name: '宝宝A', currentMonths: 9 });

  env.logout();
  assert.strictEqual(env.utils.profileStore.getProfile(), null, '游客不得看到上一个账号的档案');

  env.utils.profileStore.saveProfile({ name: '游客宝宝', currentMonths: 3 });
  env.login('user-a');
  assert.strictEqual(env.utils.profileStore.getProfile().name, '宝宝A', '重新登录恢复自己分区，不被游客档案覆盖');
  assert.strictEqual(env.utils.profileStore.getProfile().currentMonths, 9);
});

test('档案-3：字段级合并——只改昵称保留月龄，只改月龄保留昵称', () => {
  const env = createEnv();
  env.login('user-a');
  const store = env.utils.profileStore;

  store.saveProfile({ name: '芽芽', currentMonths: 7 });
  store.saveProfile({ name: '小芽' });
  assert.strictEqual(store.getProfile().currentMonths, 7, '改昵称不得清掉月龄');

  store.saveProfile({ currentMonths: 11 });
  assert.strictEqual(store.getProfile().name, '小芽', '改月龄不得清掉昵称');
  assert.strictEqual(store.getProfile().currentMonths, 11);
});

test('档案-4：旧版全局档案不自动继承；明确确认后才迁移姓名与月龄', () => {
  const env = createEnv();
  const store = env.utils.profileStore;

  // 旧版遗留：无账号归属
  env.storage.set(LEGACY_PROFILE_KEY, { name: '旧宝宝', currentMonths: 15 });
  env.login('user-a');

  assert.strictEqual(store.getProfile(), null, '登录后不得自动继承 legacy 档案');
  assert.deepStrictEqual(store.getCandidate().needsLegacyConfirm, true, '只能标记为"待确认"');

  const refused = store.adoptLegacy({ confirmed: false });
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.reason, 'not-confirmed');
  assert.strictEqual(store.getProfile(), null, '未确认时不得写入任何数据');

  const blocked = store.adoptLegacy({ confirmed: true, serverHasProfile: true });
  assert.strictEqual(blocked.ok, false, '服务端已有档案时仍需用户单独确认归属');
  assert.strictEqual(blocked.reason, 'server-profile-exists');

  const adopted = store.adoptLegacy({ confirmed: true });
  assert.strictEqual(adopted.ok, true);
  assert.deepStrictEqual(
    { name: adopted.profile.name, months: adopted.profile.currentMonths },
    { name: '旧宝宝', months: 15 },
  );

  // 迁移只发生在确认人的分区；其他账号依然看不到
  env.login('user-b');
  assert.strictEqual(store.getProfile(), null, '迁移结果不得被其他账号读取');
});

test('档案-5：确认迁移只补缺失字段，不覆盖本账号已填内容', () => {
  const env = createEnv();
  const store = env.utils.profileStore;
  env.storage.set(LEGACY_PROFILE_KEY, { name: '旧宝宝', currentMonths: 15 });

  env.login('user-a');
  store.saveProfile({ name: '新宝宝' });
  const adopted = store.adoptLegacy({ confirmed: true });

  assert.strictEqual(adopted.profile.name, '新宝宝', '已有昵称不被旧缓存覆盖');
  assert.strictEqual(adopted.profile.currentMonths, 15, '缺失的月龄可以补齐');
});

/* ================= 3. 月龄 read-merge（档案页真实链路） ================= */

test('档案-6：服务端只有昵称时，保留本账号月龄，且不写全局键', async () => {
  const env = createEnv();
  env.login('user-a');
  env.utils.profileStore.saveProfile({ currentMonths: 12 });

  const { page } = loadProfilePage(env, {
    babyFn: () => Promise.resolve({ ok: true, data: { baby: { nickname: '服务端昵称' } } }),
  });
  page.loadLocalProfile();
  page.syncBabyFromServer();
  await flush();

  const saved = env.storage.get(PROFILE_SCOPE_KEY)['u:user-a'];
  assert.strictEqual(saved.name, '服务端昵称');
  assert.strictEqual(saved.currentMonths, 12, '本账号月龄必须保留（read-merge）');
  assert.strictEqual(env.storage.has(LEGACY_PROFILE_KEY), false, '不得回写无归属的全局键');
});

test('档案-7：同步响应返回时账号已切换 → 不写入新账号分区，也不向新账号推送旧昵称', async () => {
  const env = createEnv();
  env.login('user-a');

  let resolveBaby;
  const pending = new Promise((r) => { resolveBaby = r; });
  const { page, calls } = loadProfilePage(env, { babyFn: () => pending });

  page.loadLocalProfile();
  page.syncBabyFromServer();          // A 发起
  env.login('user-b');                // 响应前切到 B
  resolveBaby({ ok: true, data: { baby: { nickname: 'A的昵称' } } });
  await flush();

  const map = env.storage.get(PROFILE_SCOPE_KEY) || {};
  assert.strictEqual(map['u:user-b'], undefined, 'A 的昵称绝不能落到 B 的分区');
  assert.strictEqual(map['u:user-a'], undefined, '账号已切换，本次结果整体丢弃');
  assert.deepStrictEqual(calls.saveBaby, [], '不得用 B 的登录态把 A 的昵称推给服务端');
});

test('档案-8：游客发起同步、请求期间完成登录 → 结果归入新登录账号（不丢弃）', async () => {
  const env = createEnv();
  let resolveBaby;
  const pending = new Promise((r) => { resolveBaby = r; });
  const { page } = loadProfilePage(env, { babyFn: () => pending });

  page.loadLocalProfile();     // 游客
  page.syncBabyFromServer();   // 请求期间 userRequest 会完成自动登录；这里手动模拟
  env.login('user-a');
  resolveBaby({ ok: true, data: { baby: { nickname: '登录后的昵称' } } });
  await flush();

  const saved = env.storage.get(PROFILE_SCOPE_KEY)['u:user-a'];
  assert.ok(saved, '登录后应把服务端档案写入该账号分区');
  assert.strictEqual(saved.name, '登录后的昵称');
  assert.strictEqual(page.data.babyName, '登录后的昵称');
});

/* ================= 4. 会员到期时间 ================= */

test('会员-1：到期时间按账号隔离，B 不会继承 A 的"曾开通"状态', () => {
  const env = createEnv();
  const store = env.utils.memberStore;
  const past = new Date(Date.now() - 3 * 86400000).toISOString();
  const future = new Date(Date.now() + 30 * 86400000).toISOString();

  env.login('user-a');
  store.writeExpiry(future);
  assert.strictEqual(store.readExpiry(), future);

  env.login('user-b');
  assert.strictEqual(store.readExpiry(), '', 'B 不得读到 A 的到期时间');
});

test('会员-2：旧版全局 pm_member_expiry_at 不被任何账号读取', () => {
  const env = createEnv();
  const past = new Date(Date.now() - 86400000).toISOString();
  env.storage.set(LEGACY_MEMBER_KEY, past);

  env.login('user-a');
  assert.strictEqual(env.utils.memberStore.readExpiry(), '', '旧键无归属，不能当作曾开通');
  env.logout();
  assert.strictEqual(env.utils.memberStore.readExpiry(), '', '游客同样不得读取旧键');
  assert.strictEqual(env.storage.get(LEGACY_MEMBER_KEY), past, '旧键只保留为历史，不删除');
});

/* ================= 5. 邀请码 ================= */

test('邀请-1：同一会话内切换账号，A 暂存的邀请码不会被 B 自动绑定', () => {
  const env = createEnv();
  const store = env.utils.inviteStore;

  env.login('user-a');
  assert.strictEqual(store.stageCode('ABCD1234'), true);
  assert.strictEqual(store.readBindableCode(), 'ABCD1234', 'A 自己可以绑定');

  env.login('user-b');
  assert.strictEqual(store.readBindableCode(), '', 'B 不得使用 A 遗留的邀请码');
});

test('邀请-2：游客期暂存（本次会话）→ 登录后可绑定', () => {
  const env = createEnv();
  const store = env.utils.inviteStore;

  assert.strictEqual(store.stageCode('GUEST88'), true); // 未登录，暂存在 guest 分区
  assert.strictEqual(store.readBindableCode(), '', '未登录不发起绑定');

  env.login('user-a');
  assert.strictEqual(store.readBindableCode(), 'GUEST88', '同一会话内登录后可继续绑定');
});

test('邀请-3：上一次会话遗留的邀请码不自动绑定', () => {
  const env = createEnv();
  const store = env.utils.inviteStore;
  env.login('user-a');

  // 模拟上次启动遗留（会话标识不同）
  env.storage.set(INVITE_PENDING_KEY, {
    'u:user-a': { code: 'OLDCODE1', stagedScope: 'u:user-a', sessionId: 's_previous_launch', stagedAt: 1 },
  });
  assert.strictEqual(store.readBindableCode(), '', '跨会话遗留码不得自动绑定');
  assert.ok(env.storage.get(INVITE_PENDING_KEY), '历史记录保留，不删除');
});

test('邀请-4：旧版全局 pm_invite_code 字符串不参与自动绑定', () => {
  const env = createEnv();
  env.login('user-a');
  env.storage.set(LEGACY_INVITE_KEY, 'LEGACY99');
  env.storage.set(LEGACY_INVITE_DONE_KEY, 'DONE0001');

  assert.strictEqual(env.utils.inviteStore.readBindableCode(), '', '无归属的旧键不得使用');
  assert.strictEqual(env.storage.get(LEGACY_INVITE_KEY), 'LEGACY99', '旧键原样保留');
});

test('邀请-5：已处理码按账号隔离，A 处理过不影响 B', () => {
  const env = createEnv();
  const store = env.utils.inviteStore;

  env.login('user-a');
  store.stageCode('SHARED01');
  store.markProcessed('SHARED01');
  assert.strictEqual(store.readBindableCode(), '');
  assert.strictEqual(env.storage.get(INVITE_DONE_KEY)['u:user-a'].code, 'SHARED01');

  env.login('user-b');
  assert.strictEqual(store.readDoneForScope('u:user-b'), '', 'B 没有处理过该码');
  assert.strictEqual(store.stageCode('SHARED01'), true, 'B 仍可正常使用同一个码');
});

test('邀请-6：档案页在换账号后不再发起绑定请求', async () => {
  const env = createEnv();
  const store = env.utils.inviteStore;

  env.login('user-a');
  store.stageCode('SWITCH01');

  const { page, calls } = loadProfilePage(env);
  env.login('user-b');          // 页面仍在，但账号已切换
  page.tryBindStoredInvite();
  await flush();

  assert.deepStrictEqual(calls.bind, [], 'B 不得替 A 绑定邀请码');
});

/* ================= 6. 足迹归属 ================= */

test('足迹-1：新足迹落库即带上当前账号归属；登出后带 guest 归属', () => {
  const env = createEnv();
  env.login('user-a');
  env.utils.storage.saveFootprint({ id: 'fp_a', activityTitle: 'A 的打卡', date: '2026-11-18' });

  env.logout();
  env.utils.storage.saveFootprint({ id: 'fp_guest', activityTitle: '游客打卡', date: '2026-11-18' });

  const list = env.storage.get(FOOTPRINTS_KEY);
  assert.strictEqual(list.find((r) => r.id === 'fp_a').ownerKey, 'u:user-a');
  assert.strictEqual(list.find((r) => r.id === 'fp_guest').ownerKey, 'guest');
});

test('足迹-2：A/B 切换后各自只见自己的记录，归属未知旧记录保留展示', () => {
  const env = createEnv();
  env.storage.set(FOOTPRINTS_KEY, [
    { id: 'fp_a', activityTitle: 'A', ownerKey: 'u:user-a' },
    { id: 'fp_b', activityTitle: 'B', ownerKey: 'u:user-b' },
    { id: 'fp_legacy', activityTitle: '旧记录' },
  ]);

  env.login('user-b');
  const visible = env.utils.storage.getFootprintsForScope().map((r) => r.id);
  assert.deepStrictEqual(visible.sort(), ['fp_b', 'fp_legacy'], '不得展示 A 的记录，旧记录保留');
  assert.strictEqual(env.storage.get(FOOTPRINTS_KEY).length, 3, '一条都不删除');
});

test('足迹-3：A 的记录被 B 上传时全部跳过，数据完整保留', async () => {
  const env = createEnv();
  const records = [
    { id: 'fp_a1', activityTitle: 'A1', ownerKey: 'u:user-a', date: '2026-11-18' },
    { id: 'fp_g', activityTitle: '游客', ownerKey: 'guest', date: '2026-11-18' },
    { id: 'fp_old', activityTitle: '旧记录', date: '2026-11-18' },
  ];
  env.storage.set(FOOTPRINTS_KEY, records.slice());
  env.login('user-b');

  let posted = 0;
  env.wx.request = (options) => {
    if ((options.method || 'GET') === 'POST') posted += 1;
    options.success({ statusCode: 200, data: { items: [], total: 0, page: 1, pageSize: 50 } });
  };

  const res = await env.utils.recordsApi.uploadLocalFootprints({ records, scope: 'u:user-b' });
  assert.strictEqual(res.uploaded, 0, '没有一条属于 B');
  assert.strictEqual(posted, 0, '不发起任何写入请求');
  assert.strictEqual(env.storage.get(FOOTPRINTS_KEY).length, 3, '本地记录完整保留');
});

test('足迹-4：云端合并的记录补上当前账号归属，避免被其他账号再上传', async () => {
  const env = createEnv();
  env.login('user-a');
  env.utils.storage.mergeServerFootprints([
    { id: 'srv_1', activityTitle: '云端记录', date: '2026-11-18', timestamp: Date.now() },
  ]);

  const saved = env.storage.get(FOOTPRINTS_KEY)[0];
  assert.strictEqual(saved.ownerKey, 'u:user-a');
  assert.strictEqual(saved.syncOwner, 'u:user-a');
});

test('足迹-5：合并云端记录时按「请求发起时」的账号落库，不标成当前账号', () => {
  const env = createEnv();
  env.login('user-b'); // 当前登录已是 B
  env.utils.storage.mergeServerFootprints(
    [{ id: 'srv_a1', activityTitle: 'A 的云端记录', date: '2026-11-18', timestamp: Date.now() }],
    'u:user-a', // 但数据是 A 请求回来的
  );

  const saved = env.storage.get(FOOTPRINTS_KEY)[0];
  assert.strictEqual(saved.ownerKey, 'u:user-a', '归属必须是请求发起账号，不得写成 B');
  assert.strictEqual(saved.syncOwner, 'u:user-a');
  assert.deepStrictEqual(
    env.utils.storage.getFootprintsForScope('u:user-b').map((r) => r.id),
    [],
    'B 的日历不应出现 A 的云端记录',
  );
});

/* ================= 7. handleReset ================= */

test('重置-1：handleReset 不调用 clearStorageSync，只清当前账号档案', async () => {
  const env = createEnv();
  env.storage.set(PROFILE_SCOPE_KEY, {
    'u:user-a': { name: '宝宝A', currentMonths: 9 },
    'u:user-b': { name: '宝宝B', currentMonths: 20 },
    guest: { name: '游客宝宝', currentMonths: 3 },
  });
  env.storage.set(FOOTPRINTS_KEY, [
    { id: 'fp_a', activityTitle: 'A', ownerKey: 'u:user-a' },
    { id: 'fp_legacy', activityTitle: '旧记录' },
  ]);
  env.login('user-b');

  const { page, calls } = loadProfilePage(env);
  let modalOpt;
  env.wx.showModal = (opt) => { modalOpt = opt; opt.success({ confirm: true }); };
  page.handleReset();
  await flush();

  assert.strictEqual(env.flags.clearStorageCalled, false, '禁止调用 wx.clearStorageSync');
  assert.strictEqual(modalOpt.content.indexOf('成长足迹会保留') >= 0, true, '文案需明确足迹保留');

  const map = env.storage.get(PROFILE_SCOPE_KEY);
  assert.strictEqual(map['u:user-b'], undefined, '只清 B 的档案');
  assert.strictEqual(map['u:user-a'].name, '宝宝A', 'A 的档案不受影响');
  assert.strictEqual(map.guest.name, '游客宝宝', '游客档案不受影响');
  assert.strictEqual(env.storage.get(FOOTPRINTS_KEY).length, 2, '足迹一条不删');
  assert.ok(env.storage.get('pm_token'), '登录态不被清除');
  // 本期规则：清空本地档案与删除云端数据是不同操作。handleReset 只清本地，
  // 不回传服务器（不删除/覆盖云端昵称），服务端历史数据保留不动。
  assert.strictEqual(JSON.stringify(calls.saveBaby), JSON.stringify([]), '清空本地档案不回传、不删除云端数据');
});

test('重置-2：重置后页面回到默认占位，不会复用上一个账号的档案', async () => {
  const env = createEnv();
  env.storage.set(PROFILE_SCOPE_KEY, {
    'u:user-a': { name: '宝宝A', currentMonths: 9 },
  });
  env.login('user-b');

  const { page } = loadProfilePage(env);
  env.wx.showModal = (opt) => opt.success({ confirm: true });
  page.handleReset();
  await flush();

  assert.strictEqual(page.data.babyName, '', '重置后昵称回到未建档占位');
  assert.strictEqual(page.data.babyAge, null, '重置后月龄回到未选择占位');
  assert.strictEqual(page.data.hasLocalProfile, false);
  assert.strictEqual(env.storage.get(PROFILE_SCOPE_KEY)['u:user-a'].name, '宝宝A');
});

/* ================= 8. 源码约束 ================= */

test('源码-1：页面与存储层不再直接使用无归属的旧键', () => {
  const files = [
    path.join(ROOT, 'pages/profile/profile.js'),
    path.join(ROOT, 'pages/index/index.js'),
    path.join(ROOT, 'utils/storage.js'),
    path.join(ROOT, 'utils/records-api.js'),
  ];
  files.forEach((file) => {
    const code = fs.readFileSync(file, 'utf8');
    assert.strictEqual(code.indexOf('wx.clearStorageSync('), -1, path.basename(file) + ' 不得调用 clearStorageSync');
    assert.strictEqual(code.indexOf('pm_active_uid'), -1, path.basename(file) + ' 不得使用 pm_active_uid 作为身份');
  });

  const profileCode = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.js'), 'utf8');
  assert.strictEqual(profileCode.indexOf("wx.setStorageSync('baby_profile'"), -1, '档案页不得写全局档案键');
  assert.strictEqual(profileCode.indexOf("wx.getStorageSync('pm_invite_code')"), -1, '档案页不得读全局邀请码键');
  assert.strictEqual(profileCode.indexOf("wx.getStorageSync('pm_member_expiry_at')"), -1, '档案页不得读全局会员到期键');

  const indexCode = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
  assert.strictEqual(indexCode.indexOf("wx.getStorageSync('baby_profile')"), -1, '首页不得读全局档案键');
});
