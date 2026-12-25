/**
 * 邀请链路端到端测试（2026-11-20 补齐）
 *
 * 覆盖链路：点击邀请链接 → 微信登录 → 自动绑定 → 双方各得 3 天会员。
 * 只测客户端编排逻辑（auth 登录事件 / invite-store 暂存 / invite-flow 绑定），
 * 服务端奖励规则不在本测试范围（由后端测试覆盖）。
 *
 * 运行：node --test miniprogram/tests/invite-link-flow.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 构造一套「真实 auth / account-scope / invite-store / invite-flow + 受控 request」环境。
 * request stub 根据 path 分发；bind 结果可通过 env.setBindResult / env.setBindBehavior 控制。
 */
function createEnv() {
  const storage = new Map();
  const toasts = [];
  const state = {
    bindResult: { ok: true, data: { invite: { id: 'inv-1' } } },
    bindFn: null, // 自定义 (code) => result | Promise<result>
    bindCalls: [],
    loginCount: 0,
    loginShouldFail: false,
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
    showToast: (opt) => toasts.push({ title: opt && opt.title, icon: opt && opt.icon }),
    login: (obj) => {
      state.loginCount += 1;
      if (state.loginShouldFail) {
        obj && obj.fail && obj.fail({ errMsg: 'login:fail' });
        return;
      }
      obj && obj.success && obj.success({ code: 'wxcode-' + state.loginCount });
    },
  };

  function makeToken(expSec, userId) {
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
    return header + '.' + payload + '.sig';
  }
  function grantSession(userId) {
    storage.set('pm_token', makeToken(Math.floor(Date.now() / 1000) + 3600, userId));
    storage.set('pm_user', { id: userId });
  }

  // request stub：登录 + 邀请接口
  const requestStub = {
    request: (opts) => {
      const p = String(opts.path || '');
      if (p.indexOf('/auth/login') >= 0) {
        return Promise.resolve({
          ok: true,
          data: { token: makeToken(Math.floor(Date.now() / 1000) + 3600), user: { id: 'new-user-1' } },
        });
      }
      if (p.indexOf('/invite/bind') >= 0) {
        const code = opts.data && opts.data.inviteCode;
        state.bindCalls.push(code);
        if (typeof state.bindFn === 'function') {
          return Promise.resolve(state.bindFn(code));
        }
        return Promise.resolve(state.bindResult);
      }
      if (p.indexOf('/invite/info') >= 0 || p.indexOf('/invite/progress') >= 0) {
        return Promise.resolve({ ok: false, error: { type: 'auth' } });
      }
      return Promise.resolve({ ok: false, error: { type: 'http', statusCode: 404 } });
    },
  };

  const overrides = {
    [path.join(ROOT, 'utils/request.js')]: requestStub,
  };
  const loader = createLoader(wx, overrides);

  const auth = loader(path.join(ROOT, 'utils/auth.js'));
  const scope = loader(path.join(ROOT, 'utils/account-scope.js'));
  const inviteStore = loader(path.join(ROOT, 'utils/invite-store.js'));
  const inviteFlow = loader(path.join(ROOT, 'utils/invite-flow.js'));

  function setBindResult(result) { state.bindResult = result; state.bindFn = null; }
  function setBindBehavior(fn) { state.bindFn = fn; }
  function reset() {
    state.bindCalls.length = 0;
    state.bindResult = { ok: true, data: { invite: { id: 'inv-1' } } };
    state.bindFn = null;
    toasts.length = 0;
  }

  return {
    wx, storage, toasts, state, auth, scope, inviteStore, inviteFlow,
    grantSession, setBindResult, setBindBehavior, reset, flush,
    // 模拟冷启动：内存 sessionId 重置 + 模块级 binding 锁重置，Storage 保留
    simulateRestart() {
      scope.__resetSessionId();
      inviteFlow.__resetForTest();
    },
  };
}

/* ============ 场景测试 ============ */

test('场景A：分享链接暂存邀请码 → 首次微信登录 → 自动绑定成功、双方各得3天', async () => {
  const env = createEnv();
  // B 点击 A 的链接：以游客身份暂存邀请码
  assert.equal(env.inviteStore.stageCode('ABCD1234'), true);
  assert.equal(env.inviteStore.readBindableCode(), '', '未登录时不绑定');

  // B 首次微信登录（真实走 wx.login → 换 token）
  const login = await env.auth.ensureLogin();
  assert.equal(login.ok, true, '首次登录成功');
  await env.flush(); await env.flush();

  assert.deepEqual(env.state.bindCalls, ['ABCD1234'], '登录成功后自动调用 bind 一次');
  assert.ok(env.toasts.some((t) => /邀请成功/.test(t.title) && /3天会员/.test(t.title)), '提示双方各得3天');
  assert.equal(env.inviteStore.readBindableCode(), '', '成功后清除暂存码');
});

test('场景B：点击链接但未登录：邀请码保留，不发起绑定、不发奖', async () => {
  const env = createEnv();
  env.inviteStore.stageCode('GUEST88');
  const started = await env.inviteFlow.tryAutoBind();
  assert.equal(started, false, '未登录不发起绑定');
  assert.deepEqual(env.state.bindCalls, [], '没有 bind 请求');
  assert.equal(env.inviteStore.readBindableCode(), '', '未登录读不到可绑定码（但仍存在于 Storage）');
  // 直接确认 Storage 里的码还在（游客分区）
  const pending = env.storage.get('pm_invite_code_by_scope');
  assert.ok(pending && pending.guest && pending.guest.code === 'GUEST88', '邀请码仍保留在游客分区');
  assert.equal(env.toasts.length, 0, '不发奖不误报');
});

test('场景C：B 暂存码后首次登录成功 → 自动绑定成功发奖', async () => {
  const env = createEnv();
  env.inviteStore.stageCode('NEW8888');
  await env.auth.ensureLogin();
  await env.flush(); await env.flush();
  assert.deepEqual(env.state.bindCalls, ['NEW8888']);
  assert.equal(env.inviteStore.readDoneForScope(env.scope.getScope()), 'NEW8888', '标记为已处理');
});

test('场景D：普通用户主动搜索小程序并首次登录：不绑定邀请、不赠送会员', async () => {
  const env = createEnv();
  // 没有暂存任何邀请码，直接登录
  const login = await env.auth.ensureLogin();
  assert.equal(login.ok, true);
  await env.flush(); await env.flush();
  assert.deepEqual(env.state.bindCalls, [], '无邀请码，绝不发起绑定');
  assert.equal(env.toasts.length, 0, '不发奖不提示');
});

test('场景E：老用户点击邀请链接：服务端拒绝，不产生新奖励', async () => {
  const env = createEnv();
  env.grantSession('old-user-1'); // 已是老用户（有登录态）
  env.setBindResult({ ok: false, error: { type: 'http', code: 'NOT_NEW_USER', message: '仅新用户可参与' } });
  env.inviteStore.stageCode('OLDUSER1');
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.deepEqual(env.state.bindCalls, ['OLDUSER1'], '发起绑定请求，由服务端判定');
  assert.ok(env.toasts.some((t) => !/邀请成功/.test(t.title)), '不宣称邀请成功');
  assert.equal(env.inviteStore.readBindableCode(), '', '确定性失败后清除码，不反复重试');
});

test('场景F：B 已绑定过其他邀请人，再点 A 的链接：不改原关系、不重复发奖', async () => {
  const env = createEnv();
  env.grantSession('bound-user');
  env.setBindResult({ ok: false, error: { type: 'http', code: 'ALREADY_BOUND', message: '已绑定过邀请人' } });
  env.inviteStore.stageCode('SECOND01');
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.deepEqual(env.state.bindCalls, ['SECOND01']);
  assert.ok(env.toasts.some((t) => /已建立|无需重复/.test(t.title)), '提示邀请关系已建立，不宣称奖励');
  assert.equal(env.inviteStore.readBindableCode(), '', '已绑定码被清除');
});

test('场景G：邀请码无效：不发奖', async () => {
  const env = createEnv();
  env.grantSession('user-g');
  env.setBindResult({ ok: false, error: { type: 'http', code: 'INVITE_CODE_INVALID', message: '邀请码无效' } });
  env.inviteStore.stageCode('BADCODE1');
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.ok(!env.toasts.some((t) => /邀请成功/.test(t.title)), '不发奖');
  assert.equal(env.inviteStore.readBindableCode(), '', '无效码清除');
});

test('场景H：绑定接口网络失败：邀请码保留，后续可重试', async () => {
  const env = createEnv();
  env.grantSession('user-h');
  env.setBindResult({ ok: false, error: { type: 'network', message: '网络连接失败' } });
  env.inviteStore.stageCode('RETRY001');
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.deepEqual(env.state.bindCalls, ['RETRY001']);
  assert.equal(env.inviteStore.readBindableCode(), 'RETRY001', '网络失败保留邀请码');

  // 网络恢复后重试成功
  env.setBindResult({ ok: true, data: {} });
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.deepEqual(env.state.bindCalls, ['RETRY001', 'RETRY001'], '重试再次发起绑定');
  assert.equal(env.inviteStore.readBindableCode(), '', '成功后清除');
});

test('场景I：登录过程中小程序重启：邀请码不丢失，登录后仍可自动绑定', async () => {
  const env = createEnv();
  // 游客点击链接暂存码
  env.inviteStore.stageCode('RESTART1');
  // 模拟冷启动：内存 sessionId 与锁重置，但 Storage 保留（token/邀请码都在）
  env.simulateRestart();
  // 重启后用户已完成登录（token 从 Storage 恢复）
  env.grantSession('restart-user');
  // 新的会话内读取邀请码：应仍可读（时效窗口内），不受 sessionId 变化影响
  const code = env.inviteStore.readBindableCode();
  assert.equal(code, 'RESTART1', '重启后邀请码不丢失');
  await env.inviteFlow.tryAutoBind();
  await env.flush();
  assert.deepEqual(env.state.bindCalls, ['RESTART1'], '重启后自动绑定成功');
});

test('场景J：绑定请求重复执行：客户端防重，只发一次请求', async () => {
  const env = createEnv();
  env.grantSession('user-j');
  env.inviteStore.stageCode('DUP0001');
  let release;
  const gate = new Promise((r) => { release = r; });
  env.setBindBehavior(() => gate.then(() => ({ ok: true, data: {} })));

  const p1 = env.inviteFlow.tryAutoBind(); // 发起第一个（挂起）
  const p2 = env.inviteFlow.tryAutoBind(); // 防重：应被拒绝
  assert.equal(await p2, false, '第二个重复请求被防重拦截');
  release();
  assert.equal(await p1, true, '第一个请求成功');
  await env.flush();
  assert.equal(env.state.bindCalls.length, 1, '只调用一次 bind 接口（防重复发奖）');
});

test('安全：换账号后不得使用上一账号暂存的邀请码', async () => {
  const env = createEnv();
  env.grantSession('user-a');
  env.inviteStore.stageCode('ACCOUNT1');
  // 换账号
  env.grantSession('user-b');
  assert.equal(env.inviteStore.readBindableCode(), '', 'B 不得使用 A 暂存的码');
  const started = await env.inviteFlow.tryAutoBind();
  assert.equal(started, false, '换账号后不发起绑定');
  assert.deepEqual(env.state.bindCalls, [], '无绑定请求');
});

test('安全：超过时效窗口的遗留邀请码不自动使用', async () => {
  const env = createEnv();
  env.grantSession('user-old');
  // 直接写入一条 25 小时前暂存的码
  const pending = { 'u:user-old': { code: 'OLD1234', stagedScope: 'u:user-old', sessionId: 's_old', stagedAt: Date.now() - 25 * 60 * 60 * 1000 } };
  env.storage.set('pm_invite_code_by_scope', pending);
  assert.equal(env.inviteStore.readBindableCode(), '', '过期遗留码不自动绑定');
});
