/**
 * 微信隐私授权机制回归测试（2026-11-18 提审整改）
 *
 * 锁定本次改造，防止回退：
 *  1. utils/privacy.js 能力检测 + 降级：基础库不支持 / 查询异常时返回 needAuthorization=false，绝不阻断主流程
 *  2. getPrivacySetting 正确透传 needAuthorization
 *  3. openPrivacyContract 转发到 wx.openPrivacyContract，失败静默
 *  4. 组件 _privacyGate：needAuthorization=true 时显示弹层、暂存动作；同意后重放；拒绝只取消本次动作
 *  5. WXML 使用官方 open-type="agreePrivacyAuthorization" 按钮 + 查看指引入口
 *  6. 隐私接口能力仍在（chooseMedia / saveImageToPhotosAlbum 未被移除）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ---------- 1. 以真实 wx 桩加载隐私工具 ---------- */
function loadPrivacy(wxStub) {
  const mod = { exports: {} };
  const sandbox = {
    module: mod, exports: mod.exports,
    wx: wxStub, Promise, console,
  };
  vm.runInNewContext(read('utils/privacy.js'), sandbox, { filename: 'privacy.js' });
  return mod.exports;
}

test('P1 能力检测：缺少隐私接口时 isSupported=false，降级无需授权，不抛异常', async () => {
  const p = loadPrivacy({ showToast() {} }); // 无任何隐私接口
  assert.equal(p.isSupported(), false);
  const res = await p.getPrivacySetting();
  assert.equal(res.needAuthorization, false);
  assert.equal(res._degraded, true);
  // 不支持时打开指引也不报错
  assert.doesNotThrow(() => p.openPrivacyContract());
});

test('P2 查询接口异常（抛错）时降级为无需授权，保证主流程不中断', async () => {
  const p = loadPrivacy({
    getPrivacySetting() { throw new Error('base lib error'); },
    openPrivacyContract() { throw new Error('boom'); }
  });
  const res = await p.getPrivacySetting();
  assert.equal(res.needAuthorization, false);
  assert.equal(res._degraded, true);
  assert.doesNotThrow(() => p.openPrivacyContract());
});

test('P3 getPrivacySetting 正确透传 needAuthorization 与指引名称', async () => {
  let opened = 0;
  const p = loadPrivacy({
    getPrivacySetting(o) { o.success({ needAuthorization: true, privacyContractName: '玩伴日历隐私保护指引' }); },
    openPrivacyContract(o) { opened += 1; o.success && o.success(); }
  });
  assert.equal(p.isSupported(), true);
  const res = await p.getPrivacySetting();
  assert.equal(res.needAuthorization, true);
  assert.equal(res.privacyContractName, '玩伴日历隐私保护指引');
  assert.equal(res._degraded, false);
  p.openPrivacyContract();
  assert.equal(opened, 1, '查看指引应转发到 wx.openPrivacyContract');
});

/* ---------- 2. 组件闸门行为 ---------- */
function loadComponent(privacyStub) {
  const def = {};
  const sandbox = {
    require: (p) => {
      const s = String(p);
      if (s.indexOf('privacy') >= 0) return privacyStub;
      if (s.indexOf('footprint-commit') >= 0) return { commitFootprint: () => Promise.resolve({ local: 'ok' }), MESSAGES: {} };
      if (s.indexOf('play-duration') >= 0) return { formatDurationText: () => '', resolveMinutes: () => 0 };
      return { resolveCoverUrl: (x) => (x && x.coverImage) || '' };
    },
    Component: (d) => Object.assign(def, d),
    wx: {}, console, Date, Math, Promise, Number, String, Object, Array,
  };
  vm.runInNewContext(read('components/polaroid-modal/polaroid-modal.js'), sandbox, { filename: 'polaroid-modal.js' });
  return def;
}

function makeCtx(def, mode) {
  const ctx = {
    data: Object.assign(JSON.parse(JSON.stringify(def.data)), { mode: mode || 'create' }),
    setData(patch) { Object.assign(this.data, patch); },
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });
  return ctx;
}

test('P4 needAuthorization=true：显示隐私弹层并暂存动作，不立即执行隐私接口', async () => {
  let executed = 0;
  const def = loadComponent({
    getPrivacySetting: () => Promise.resolve({ needAuthorization: true }),
    openPrivacyContract: () => {}
  });
  const ctx = makeCtx(def);
  ctx._privacyGate(() => { executed += 1; });
  await new Promise((r) => setImmediate(r));
  assert.equal(ctx.data.showPrivacyModal, true, '需授权时应弹层');
  assert.equal(executed, 0, '授权前不得执行隐私接口');
});

test('P5 点同意：完成同步后重放被暂存的动作，且弹层收起', async () => {
  let executed = 0;
  const def = loadComponent({
    getPrivacySetting: () => Promise.resolve({ needAuthorization: true }),
    openPrivacyContract: () => {}
  });
  const ctx = makeCtx(def);
  ctx._privacyGate(() => { executed += 1; });
  await new Promise((r) => setImmediate(r));
  ctx.handleAgreePrivacy();
  assert.equal(executed, 1, '同意后应重放一次动作');
  assert.equal(ctx.data.showPrivacyModal, false);
  ctx.handleAgreePrivacy(); // 重复点击不应二次执行
  assert.equal(executed, 1, '重复同意不得重复执行');
});

test('P6 点暂不使用：取消本次动作，弹层收起，不执行隐私接口', async () => {
  let executed = 0;
  const def = loadComponent({
    getPrivacySetting: () => Promise.resolve({ needAuthorization: true }),
    openPrivacyContract: () => {}
  });
  const ctx = makeCtx(def);
  ctx._privacyGate(() => { executed += 1; });
  await new Promise((r) => setImmediate(r));
  ctx.handleDeclinePrivacy();
  assert.equal(ctx.data.showPrivacyModal, false);
  assert.equal(executed, 0, '拒绝不得执行隐私接口');
  assert.equal(ctx._pendingPrivacyAction, null, '拒绝应清空暂存动作');
});

test('P7 无需授权时：直接执行动作，不弹层（不影响原有流程）', async () => {
  let executed = 0;
  const def = loadComponent({
    getPrivacySetting: () => Promise.resolve({ needAuthorization: false }),
    openPrivacyContract: () => {}
  });
  const ctx = makeCtx(def);
  ctx._privacyGate(() => { executed += 1; });
  await new Promise((r) => setImmediate(r));
  assert.equal(executed, 1);
  assert.equal(ctx.data.showPrivacyModal, false, '无需授权不应弹层');
});

test('P8 查看模式：换图仍直接短路，不触发隐私预检', () => {
  let called = false;
  const def = loadComponent({
    getPrivacySetting: () => { called = true; return Promise.resolve({ needAuthorization: true }); },
    openPrivacyContract: () => {}
  });
  const ctx = makeCtx(def, 'view');
  ctx.handleChoosePhoto();
  assert.equal(called, false, '查看模式不应进行隐私预检');
});

/* ---------- 3. WXML / 源码契约 ---------- */
test('P9 WXML 使用官方 agreePrivacyAuthorization 按钮与查看指引入口', () => {
  const wxml = read('components/polaroid-modal/polaroid-modal.wxml');
  assert.ok(wxml.includes('open-type="agreePrivacyAuthorization"'), '必须使用官方同意按钮同步状态');
  assert.ok(wxml.includes('bindagreeprivacyauthorization="handleAgreePrivacy"'), '同意回调绑定正确');
  assert.ok(wxml.includes('handleOpenPrivacyContract'), '提供查看隐私指引入口');
  assert.ok(wxml.includes('handleDeclinePrivacy'), '提供拒绝入口');
  assert.ok(wxml.includes('showPrivacyModal'), '弹层受状态控制');
});

test('P10 隐私接口能力保留，且协议已披露两个接口', () => {
  const js = read('components/polaroid-modal/polaroid-modal.js');
  assert.ok(js.includes('wx.chooseMedia'), '选图能力保留');
  assert.ok(js.includes('wx.saveImageToPhotosAlbum'), '保存相册能力保留');
  const agreements = read('utils/agreements.js');
  assert.ok(agreements.includes('wx.chooseMedia'), '选图接口已在协议披露');
  assert.ok(agreements.includes('wx.saveImageToPhotosAlbum'), '保存相册接口已在协议披露');
});

test('P11 登录/购买/月龄关键契约未变；邀请契约已更新为注册即发双方 3 天', () => {
  const recordsApi = read('utils/records-api.js');
  assert.ok(recordsApi.includes('requireExistingLogin'), '游客静默登录守卫仍在');
  const invite = fs.readFileSync(path.join(ROOT, '../backend/src/lib/invite.ts'), 'utf8');
  assert.ok(invite.includes('rewardOnBind'), '注册绑定即发奖入口存在');
  assert.ok(invite.includes('INVITE_REWARD_DAYS = 3'), '奖励天数为 3 天');
  const profileStore = read('utils/profile-store.js');
  assert.ok(profileStore.includes('currentMonths'), '月龄字段仍在');
  assert.ok(!profileStore.includes('birthDate'), '未引入出生日期字段');
});
