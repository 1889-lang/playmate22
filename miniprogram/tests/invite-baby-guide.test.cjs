/**
 * 邀请新用户首次登录后的宝宝档案引导测试（2026-11-20）
 *
 * 覆盖：绑定成功标记 → 一次性展示 → 保存/跳过 → 冷启动不重复 → 账号隔离 →
 *       老用户/无邀请码/绑定失败不触发 → 游客档案不被迁移 → 页面接线正确。
 *
 * 运行：node --test miniprogram/tests/invite-baby-guide.test.cjs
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
const PROFILE_WXSS = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.wxss'), 'utf8');
const INVITE_FLOW_JS = fs.readFileSync(path.join(ROOT, 'utils/invite-flow.js'), 'utf8');
const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeToken(expSec) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
  return header + '.' + payload + '.sig';
}

/** 真实 auth/account-scope/profile-store/invite-store/invite-flow + 受控 wx/request */
function createEnv() {
  const storage = new Map();
  const toasts = [];
  const state = {
    bindCalls: [],
    bindResult: { ok: true, data: { invite: { id: 'inv-1' }, reward: { days: 3, rewarded: true } } },
  };
  const wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => { storage.set(k, v); },
    removeStorageSync: (k) => { storage.delete(k); },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    base64ToArrayBuffer: (b64) => {
      const buf = Buffer.from(b64, 'base64');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    showToast: (o) => toasts.push((o && o.title) || ''),
    login: (o) => { o && o.success && o.success({ code: 'wxcode-1' }); },
  };
  const requestStub = {
    request: (o) => {
      const p = String(o.path || '');
      if (p.indexOf('/auth/login') >= 0) {
        return Promise.resolve({
          ok: true,
          data: { token: makeToken(Math.floor(Date.now() / 1000) + 3600), user: { id: 'new-user-1' } },
        });
      }
      if (p.indexOf('/invite/bind') >= 0) {
        state.bindCalls.push(o.data && o.data.inviteCode);
        return Promise.resolve(state.bindResult);
      }
      return Promise.resolve({ ok: false, error: { type: 'http', statusCode: 404 } });
    },
  };
  const overrides = { [path.join(ROOT, 'utils/request.js')]: requestStub };
  const makeLoader = () => createLoader(wx, overrides);
  const grantSession = (userId) => {
    storage.set('pm_token', makeToken(Math.floor(Date.now() / 1000) + 3600));
    storage.set('pm_user', { id: userId });
  };
  return { storage, toasts, state, wx, makeLoader, grantSession };
}

function loadCore(env) {
  const loader = env.makeLoader();
  return {
    auth: loader(path.join(ROOT, 'utils/auth.js')),
    scope: loader(path.join(ROOT, 'utils/account-scope.js')),
    profileStore: loader(path.join(ROOT, 'utils/profile-store.js')),
    inviteStore: loader(path.join(ROOT, 'utils/invite-store.js')),
    inviteFlow: loader(path.join(ROOT, 'utils/invite-flow.js')),
    onboarding: loader(path.join(ROOT, 'utils/invite-onboarding.js')),
  };
}

/* ============ 触发条件与防重复 ============ */

test('场景1：邀请链接 → 首次登录 → 绑定成功发奖 → 标记待引导并广播一次', async () => {
  const env = createEnv();
  const core = loadCore(env);
  let boundEvents = 0;
  let boundPayload = null;
  core.inviteFlow.onInviteBound((data) => { boundEvents += 1; boundPayload = data; });

  assert.equal(core.inviteStore.stageCode('ABCD1234'), true);
  await core.auth.ensureLogin();
  await flush(); await flush();

  assert.deepEqual(env.state.bindCalls, ['ABCD1234'], '绑定请求发出');
  assert.ok(env.toasts.some((t) => /邀请成功/.test(t) && /3天会员/.test(t)), '奖励提示不变');
  assert.equal(boundEvents, 1, '绑定成功广播一次');
  // invite-api 现有封装只透出 { invite }；res.ok=true 本身即代表服务端同请求已完成发奖
  assert.ok(boundPayload && boundPayload.invite, '广播携带服务端确认的邀请关系');
  assert.equal(core.onboarding.readGuideState().pending, true, '标记待完善宝宝档案');
  assert.equal(core.onboarding.claimGuide(), true, '可领取引导一次');
  assert.equal(core.onboarding.claimGuide(), false, '不可重复领取');
});

test('场景2：新用户填昵称+月龄保存成功（昵称选填、月龄必填，只写当前分区）', async () => {
  const env = createEnv();
  const core = loadCore(env);
  env.grantSession('fresh-a');
  core.onboarding.markPendingFromInvite();
  assert.equal(core.onboarding.claimGuide(), true);

  const saved = core.profileStore.saveProfile({ name: '小宝', currentMonths: 9 });
  assert.equal(saved.name, '小宝');
  assert.equal(saved.currentMonths, 9);
  core.onboarding.markDone();
  assert.equal(core.onboarding.readGuideState().status, 'done');
  assert.equal(core.onboarding.claimGuide(), false, '保存后不再引导');
});

test('场景3：只填月龄、不填昵称，保存成功', () => {
  const env = createEnv();
  const core = loadCore(env);
  env.grantSession('fresh-b');
  const saved = core.profileStore.saveProfile({ name: '', currentMonths: 6 });
  assert.equal(saved.name, '');
  assert.equal(saved.currentMonths, 6, '月龄必填项可独立保存');
});

test('场景4：稍后再说 → 状态 settled，跳过后重新进入不重复', () => {
  const env = createEnv();
  const core = loadCore(env);
  env.grantSession('skip-user');
  core.onboarding.markPendingFromInvite();
  assert.equal(core.onboarding.claimGuide(), true);
  core.onboarding.markSkipped();

  // 模拟冷启动：模块重新加载，Storage 保留
  const afterRestart = loadCore(env);
  assert.equal(afterRestart.onboarding.readGuideState().status, 'skipped');
  assert.equal(afterRestart.onboarding.claimGuide(), false, '跳过后不再弹出');
});

test('场景5：已有档案的新用户不标记待引导', () => {
  const env = createEnv();
  const core = loadCore(env);
  env.grantSession('with-profile');
  core.profileStore.saveProfile({ name: '已有宝宝', currentMonths: 12 });
  assert.equal(core.onboarding.markPendingFromInvite(), false, '已有档案不标记');
  assert.equal(core.onboarding.claimGuide(), false, '已有档案不展示');
});

test('场景6：普通用户无邀请码首次登录：不发奖、不触发邀请专属引导', async () => {
  const env = createEnv();
  const core = loadCore(env);
  let boundEvents = 0;
  core.inviteFlow.onInviteBound(() => { boundEvents += 1; });
  await core.auth.ensureLogin();
  await flush(); await flush();
  assert.deepEqual(env.state.bindCalls, [], '无绑定请求');
  assert.equal(boundEvents, 0, '无广播');
  assert.equal(core.onboarding.readGuideState().pending, undefined, '不标记待引导');
  assert.equal(core.onboarding.claimGuide(), false);
});

test('场景7：绑定失败不误报奖励，也不标记引导', async () => {
  const env = createEnv();
  const core = loadCore(env);
  env.state.bindResult = { ok: false, error: { type: 'http', code: 'INVITE_CODE_INVALID', message: '邀请码无效' } };
  let boundEvents = 0;
  core.inviteFlow.onInviteBound(() => { boundEvents += 1; });
  env.grantSession('bad-code-user');
  core.inviteStore.stageCode('BADCODE1');
  await core.inviteFlow.tryAutoBind();
  await flush();
  assert.ok(!env.toasts.some((t) => /邀请成功/.test(t)), '不发奖不误报');
  assert.equal(boundEvents, 0, '失败不广播');
  assert.notEqual(core.onboarding.readGuideState().pending, true, '失败不标记引导');
});

test('场景8：账号隔离与游客档案保护', () => {
  const env = createEnv();
  const core = loadCore(env);
  // 游客本地档案：只写 guest 分区
  core.profileStore.saveProfile({ name: '游客宝宝', currentMonths: 6 });
  assert.equal(core.profileStore.readProfileForScope('guest').name, '游客宝宝');

  env.grantSession('user-a');
  assert.equal(core.onboarding.hasProfile(), false, '游客档案不算当前账号档案');
  core.onboarding.markPendingFromInvite();
  assert.equal(core.onboarding.readGuideState().pending, true);

  env.grantSession('user-b');
  assert.equal(core.onboarding.claimGuide(), false, '换账号不串用 A 的待引导状态');

  env.grantSession('user-a');
  assert.equal(core.onboarding.claimGuide(), true, '回到 A 仍可领取一次');
  const saved = core.profileStore.saveProfile({ name: 'A的宝宝', currentMonths: 10 });
  assert.equal(saved.currentMonths, 10);
  assert.equal(core.profileStore.readProfileForScope('guest').name, '游客宝宝', '游客档案未被覆盖或迁移');
});

/* ============ 页面层接线 ============ */

function createProfilePageHarness(options) {
  const opts = options || {};
  const calls = { hideTabBar: 0, showTabBar: 0, saved: [], toasts: [], boundSubscribers: [] };
  const guideState = { pending: !!opts.pending, status: '' };
  let def = null;
  const requireMap = {
    'baby-api': { fetchBaby: () => Promise.resolve({ ok: false }), saveBaby: () => Promise.resolve({ ok: true }) },
    'feedback-api': { submitFeedback: () => Promise.resolve({ ok: true }) },
    'invite-onboarding': {
      claimGuide: () => {
        if (!guideState.pending) return false;
        guideState.pending = false;
        return true;
      },
      markDone: () => { guideState.status = 'done'; },
      markSkipped: () => { guideState.status = 'skipped'; },
      markPendingFromInvite: () => {},
      hasProfile: () => false,
    },
    'vip-modal-page': {
      open() {}, close() {},
      hideTabBar: () => { calls.hideTabBar += 1; },
      showTabBar: () => { calls.showTabBar += 1; },
      forceCloseOnPageHide() {},
    },
    'profile-store': {
      getProfile: () => null,
      saveProfile: (patch) => {
        calls.saved.push(patch);
        return { name: patch.name || '', currentMonths: patch.currentMonths === undefined ? null : patch.currentMonths, updatedAt: Date.now() };
      },
      readProfileForScope: () => null,
      saveProfileForScope: () => null,
      clearProfile: () => {},
    },
    'member-store': { readExpiry: () => null, writeExpiry: () => {} },
    'invite-store': { stageCode: () => true, readBindableCode: () => '', markProcessed: () => {} },
    'account-scope': { getScope: () => 'u:test', isSameOwner: () => true, writeScoped: () => {}, readScoped: () => null },
    'auth': { getSession: () => ({ loggedIn: true, userId: 'test' }), ensureLogin: () => Promise.resolve({ ok: true }), clearToken: () => {} },
    'cloud-consent': { isCloudSaveEnabled: () => false, grant: () => ({ ok: true }), revoke: () => {} },
    'pay-api': { fetchMembershipStatus: () => Promise.resolve({ ok: false }) },
    'redeem-api': { redeem: () => Promise.resolve({ ok: true }) },
    'invite-api': {
      fetchInviteInfo: () => Promise.resolve({ ok: false }),
      fetchInviteProgress: () => Promise.resolve({ ok: false }),
      bindInviteCode: () => Promise.resolve({ ok: false }),
    },
    'invite-flow': {
      tryAutoBind: () => Promise.resolve(false),
      onInviteBound: (fn) => { calls.boundSubscribers.push(fn); return () => {}; },
    },
  };
  const wxStub = {
    showToast: (o) => calls.toasts.push((o && o.title) || ''),
    setStorageSync() {}, getStorageSync: () => '', removeStorageSync() {},
    getEnterOptionsSync: () => null, getLaunchOptionsSync: () => null,
    showModal() {}, showLoading() {}, hideLoading() {},
    setClipboardData() {}, showActionSheet() {},
  };
  const sandbox = {
    require: (p) => {
      const s = String(p);
      for (const key of Object.keys(requireMap)) if (s.indexOf(key) >= 0) return requireMap[key];
      return {};
    },
    Page: (d) => { def = d; },
    wx: wxStub, console, setTimeout, clearTimeout, Promise, Date, Math, Number, Object, Array, JSON, String,
  };
  vm.runInNewContext(PROFILE_JS, sandbox, { filename: 'profile.js' });
  assert.ok(def, 'profile.js 必须通过 Page() 注册');
  const page = Object.assign({}, def);
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  return { page, calls, guideState, def };
}

test('场景9：页面接线——绑定成功广播后展示引导；保存走现有 saveLocalProfile', () => {
  const h = createProfilePageHarness({ pending: true });
  h.page.onLoad({ inviteCode: 'ABCD1234' });
  assert.equal(h.calls.boundSubscribers.length, 1, 'onLoad 注册绑定成功订阅');

  h.calls.boundSubscribers[0](); // 模拟绑定成功广播
  assert.equal(h.page.data.showBabyGuide, true, '展示引导');
  assert.ok(h.calls.hideTabBar > 0, '展示时隐藏 TabBar');

  // 月龄必填：未选月龄不能保存
  h.page.saveBabyGuide();
  assert.ok(h.calls.toasts.some((t) => /请选择宝宝月龄/.test(t)), '未选月龄给出提示');
  assert.equal(h.guideState.status, '', '未保存不标记 done');
  assert.equal(h.page.data.showBabyGuide, true, '引导保持展示');

  // 复用现有输入与月龄选择，再保存
  h.page.onNameInput({ detail: { value: '小宝' } });
  h.page.selectMonth({ currentTarget: { dataset: { month: 9 } } });
  assert.equal(h.page.data.babyAge, 9);
  h.page.saveBabyGuide();
  assert.equal(h.page.data.showBabyGuide, false, '保存后关闭引导');
  assert.equal(h.guideState.status, 'done');
  assert.ok(h.calls.saved.some((p) => p.currentMonths === 9), '复用现有本地保存方法写入月龄');
});

test('场景10：页面接线——稍后再说关闭引导并标记；无待引导时 onShow 不弹', async () => {
  const skip = createProfilePageHarness({ pending: true });
  skip.page.onLoad({});
  skip.calls.boundSubscribers[0]();
  assert.equal(skip.page.data.showBabyGuide, true);
  skip.page.skipBabyGuide();
  assert.equal(skip.page.data.showBabyGuide, false);
  assert.equal(skip.guideState.status, 'skipped');
  assert.ok(skip.calls.showTabBar > 0, '关闭后恢复 TabBar');

  const none = createProfilePageHarness({ pending: false });
  none.page.onLoad({});
  none.page.onShow();
  await flush();
  assert.equal(none.page.data.showBabyGuide, false, '无待引导状态不弹出');
});

/* ============ 静态接线证据（防止误删/误改） ============ */

test('静态：引导只复用现有档案逻辑，未新增接口/字段，且 z-index 低于月龄弹窗', () => {
  assert.ok(INVITE_FLOW_JS.includes('markPendingFromInvite'), '绑定成功链路接入引导状态');
  assert.ok(INVITE_FLOW_JS.includes('onInviteBound'), '提供绑定成功广播');
  assert.ok(INVITE_FLOW_JS.indexOf('rewardOnBind') === -1, '客户端未改动服务端奖励逻辑');

  assert.ok(PROFILE_WXML.includes('先认识一下宝宝吧'), '引导标题');
  assert.ok(PROFILE_WXML.includes('完善宝宝信息，为你推荐更适合当前月龄的亲子陪玩活动。'), '引导说明');
  assert.ok(PROFILE_WXML.includes('保存宝宝档案') && PROFILE_WXML.includes('稍后再说'), '主次操作');
  assert.ok(PROFILE_WXML.includes('bindinput="onNameInput"'), '复用现有昵称输入');
  assert.ok(PROFILE_WXML.includes('bindtap="openAgeModal"'), '复用现有月龄弹窗');
  assert.ok(PROFILE_WXML.includes('bindtap="saveBabyGuide"') && PROFILE_WXML.includes('bindtap="skipBabyGuide"'), '事件接线');
  assert.ok(PROFILE_WXSS.includes('.guide-mask') && PROFILE_WXSS.includes('z-index: 900'), '引导层级低于月龄弹窗(1000)');

  assert.ok(PROFILE_JS.includes('maybeShowBabyGuide()'), '页面接入一次性领取');
  assert.ok(!/wx\.request|fetchBaby\(\)\s*\.then/.test(INVITE_FLOW_JS), '引导不引入新网络请求');
});
