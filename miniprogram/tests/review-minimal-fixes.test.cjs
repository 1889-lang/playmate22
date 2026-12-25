/**
 * 提审前最小整改回归测试（2026-11-18）
 *
 * 锁定本次三项改动，防止回退：
 *   1. 游客开始活动：createActivitySession 带 requireExistingLogin，游客短路、不触发 wx.login
 *   2. 个人中心主动登录入口：未登录显示「微信登录」，点击后才 ensureLogin；登录不自动开云端保存
 *   3. 邀请口径（2026-11-20 更新）：成功注册即发奖，双方各得 3 天，无打卡门槛
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ---------- 1. createActivitySession 游客守卫 ---------- */
function loadRecordsApi(capture) {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (p) => {
      const s = String(p);
      if (s.indexOf('config/env') >= 0) return { API_PREFIX: '/api/public' };
      if (s.indexOf('user-request') >= 0) {
        return {
          userRequest: (opts) => {
            capture.lastUserRequest = opts;
            // 模拟 user-request 对 requireExistingLogin 游客态的短路行为
            if (opts.requireExistingLogin === true && capture.loggedIn !== true) {
              return Promise.resolve({ ok: false, data: null, error: { type: 'auth', code: 'NO_LOGIN' } });
            }
            capture.loginAttempted = true; // 到达此处即视为会走 ensureLogin/wx.login
            return Promise.resolve({ ok: true, data: { sessionId: 'sess-1' } });
          },
        };
      }
      if (s.indexOf('asset-url') >= 0) return { resolveAssetUrl: (x) => x };
      if (s.indexOf('account-scope') >= 0) return { getScope: () => 'guest', toScope: (x) => x, isGuestScope: () => true };
      if (s.indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: capture.loggedIn === true }) };
      return {};
    },
    console, Date, Math, Number, String, Object, Array,
  };
  vm.runInNewContext(read('utils/records-api.js'), sandbox, { filename: 'records-api.js' });
  return mod.exports;
}

test('游客开始活动：createActivitySession 不申请凭证、不触发登录', async () => {
  const capture = { loggedIn: false, lastUserRequest: null, loginAttempted: false };
  const api = loadRecordsApi(capture);
  const res = await api.createActivitySession('A001', { fresh: true });
  assert.equal(res.ok, false, '游客申请凭证返回失败（不阻断本地打卡）');
  assert.equal(res.error.code, 'NO_LOGIN');
  assert.equal(capture.loginAttempted, false, '未走到 wx.login 链路');
  assert.equal(capture.lastUserRequest.requireExistingLogin, true, '带了登录态守卫参数');
});

test('已登录开始活动：凭证申请链路保留', async () => {
  const capture = { loggedIn: true, lastUserRequest: null, loginAttempted: false };
  const api = loadRecordsApi(capture);
  const res = await api.createActivitySession('A001', { fresh: true });
  assert.equal(res.ok, true, '已登录可申请凭证');
  assert.equal(res.data.sessionId, 'sess-1');
  assert.equal(capture.lastUserRequest.data.fresh, true, 'fresh 参数保留');
});

/* ---------- 2. profile 主动登录入口 ---------- */
const profileJs = read('pages/profile/profile.js');
const profileWxml = read('pages/profile/profile.wxml');

test('个人中心未登录显示微信登录入口，已登录显示退出', () => {
  assert.match(profileWxml, /wx:if="\{\{!loggedIn\}\}"[\s\S]{0,400}bindtap="handleLogin"/, '未登录分支含 handleLogin');
  assert.match(profileWxml, /bindtap="handleLogin"/, '存在登录按钮绑定');
  assert.match(profileWxml, /bindtap="handleLogout"/, '退出登录入口保留');
  assert.match(profileJs, /handleLogin\(\)\s*\{/, 'handleLogin 方法存在');
});

test('handleLogin 点击才触发登录，且不自动开启云端保存', () => {
  assert.match(profileJs, /auth\.ensureLogin\(\)/, '点击后调用 ensureLogin');
  const methodBody = profileJs.slice(profileJs.indexOf('handleLogin()'), profileJs.indexOf('handleLogout()'));
  assert.match(methodBody, /cloudConsent\.isCloudSaveEnabled\(\)/, '登录只读取授权状态，不调用 grant');
  assert.doesNotMatch(methodBody, /cloudConsent\.grant/, '登录绝不自动授权云端保存');
  assert.match(methodBody, /loggedIn:\s*false/, '失败时保持未登录态');
});

/* ---------- 3. 邀请文案口径（2026-11-20：注册成功即发，双方各 3 天） ---------- */
test('邀请文案为「成功注册双方各得 3 天」，无打卡/自然日残留', () => {
  assert.match(profileWxml, /邀请好友成功注册，双方各得 3 天会员/, '标题统一为新规则');
  // 2026-11-20：小程序端已移除邀请记录列表，仅保留规则说明中的「双方各得 3 天会员」
  assert.ok(profileWxml.includes('你们双方各得 3 天会员'), '规则说明保留双方各得 3 天会员');
  assert.ok(!profileWxml.includes('item.rewardDays'), '不再有记录列表的奖励天数绑定');
  assert.doesNotMatch(profileWxml, /不同自然日|累计 3 个自然日|3 天打卡/, '无打卡门槛文案残留');
});

/* ---------- 4. 协议口径 ---------- */
test('协议：注册即发双方各 3 天、虚拟支付、相册披露、客服注销、个人主体', () => {
  const agreements = read('utils/agreements.js');
  assert.ok(agreements.includes('成功注册'), '邀请=成功注册即发');
  assert.ok(agreements.includes('3天会员'), '双方各得 3 天会员');
  assert.doesNotMatch(agreements, /3个不同自然日|连续 3 个自然日|连续3个自然日/, '无打卡口径残留');
  assert.ok(agreements.includes('虚拟支付'), '虚拟支付披露');
  assert.ok(agreements.includes('wx.chooseMedia'), '选图接口披露');
  assert.ok(agreements.includes('wx.saveImageToPhotosAlbum'), '保存相册接口披露');
  assert.ok(agreements.includes('杜柏灵（个人）'), '个人主体全角括号');
  assert.ok(agreements.includes('客服微信 HiChengchen01 提交申请'), '注销渠道客服微信');
});
