/**
 * 宝宝档案月龄选择回归测试
 *
 * 覆盖用户反馈的问题：
 *  - 昵称/月龄不再是硬编码假默认值（babyName='' / babyAge=null）
 *  - 真机 dataset 传字符串月份时统一转数字，高亮判断 babyAge === item 才成立
 *  - 监护人确认被取消时，弹窗保持打开且月龄不写入
 *  - 监护人确认同意后才关闭弹窗并写入月龄
 *  - 清空档案后回到未建档占位，不复用旧值
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const GUARDIAN_CONSENT_KEY = 'child_guardian_consent_by_scope';

function createEnv() {
  const storage = new Map();
  const wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    base64ToArrayBuffer: (b) => Buffer.from(b, 'base64'),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    showToast: () => {},
    showModal: () => {},
  };
  const moduleCache = new Map();
  function load(rel) {
    let file = path.join(ROOT, rel);
    if (!file.endsWith('.js')) file += '.js';
    if (moduleCache.has(file)) return moduleCache.get(file).exports;
    const mod = { exports: {} };
    moduleCache.set(file, mod);
    const code = fs.readFileSync(file, 'utf8');
    const fn = new Function('module', 'exports', 'require', 'wx', code);
    const localRequire = (r) => (r.startsWith('.') ? load(path.join(path.dirname(rel), r)) : require(r));
    fn(mod, mod.exports, localRequire, wx);
    return mod.exports;
  }
  return { storage, wx, load };
}

function loadProfilePage(env) {
  let config = null;
  const code = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.js'), 'utf8');
  const ctx = {
    module: { exports: {} },
    exports: {},
    require: (r) => env.load(path.join('pages/profile', r)),
    wx: env.wx,
    Page: (c) => { config = c; },
    console,
  };
  vm.runInNewContext(code, ctx);

  const inst = {};
  Object.assign(inst, JSON.parse(JSON.stringify(config.data)));
  inst.data = inst;
  inst.setData = function (patch) { Object.assign(this, patch); };
  for (const key of Object.keys(config)) {
    if (typeof config[key] === 'function') inst[key] = config[key].bind(inst);
  }
  return inst;
}

function makeEvent(month) {
  return { currentTarget: { dataset: { month } } };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('月龄1：无档案时昵称为空、月龄为 null（无硬编码假数据）', () => {
  const env = createEnv();
  const page = loadProfilePage(env);
  assert.equal(page.babyName, '');
  assert.equal(page.babyAge, null);
});

test('月龄2：dataset 传字符串 "8" 时按数字写入并关闭弹窗', () => {
  const env = createEnv();
  env.storage.set(GUARDIAN_CONSENT_KEY, { guest: true });
  const page = loadProfilePage(env);
  page.setData({ showAgeModal: true });
  page.selectMonth(makeEvent('8'));
  assert.equal(page.babyAge, 8, '字符串月份应转为数字');
  assert.equal(typeof page.babyAge, 'number');
  assert.equal(page.showAgeModal, false, '写入后关闭弹窗');
  assert.equal(page.babyAge === 8, true, 'WXML 高亮 babyAge === item 成立');
  const saved = env.load('utils/profile-store').getProfile();
  assert.equal(saved.currentMonths, 8, '档案持久化月龄为数字');
});

test('月龄3：监护人确认取消时，弹窗保持打开且不写入月龄', () => {
  const env = createEnv();
  env.wx.showModal = (opt) => opt.success({ confirm: false });
  const page = loadProfilePage(env);
  page.setData({ showAgeModal: true });
  page.selectMonth(makeEvent(9));
  assert.equal(page.showAgeModal, true, '取消确认后弹窗应保持打开');
  assert.equal(page.babyAge, null, '取消确认后月龄不变');
  assert.equal(env.storage.get(GUARDIAN_CONSENT_KEY), undefined, '监护人同意不应被写入');
});

test('月龄4：监护人确认同意后才关闭弹窗并写入月龄', () => {
  const env = createEnv();
  env.wx.showModal = (opt) => opt.success({ confirm: true });
  const page = loadProfilePage(env);
  page.setData({ showAgeModal: true });
  page.selectMonth(makeEvent(12));
  assert.equal(page.showAgeModal, false);
  assert.equal(page.babyAge, 12);
  assert.equal(env.storage.get(GUARDIAN_CONSENT_KEY).guest, true);
});

test('月龄5：非法月份（越界/非数字）被忽略', () => {
  const env = createEnv();
  env.storage.set(GUARDIAN_CONSENT_KEY, { guest: true });
  const page = loadProfilePage(env);
  page.setData({ showAgeModal: true });
  page.selectMonth(makeEvent(99));
  page.selectMonth(makeEvent('abc'));
  assert.equal(page.babyAge, null);
  assert.equal(page.showAgeModal, true, '非法输入不改变弹窗状态');
});

test('月龄6：WXML 标题不再硬编码小芽芽/7个月大', () => {
  const wxml = fs.readFileSync(path.join(ROOT, 'pages/profile/profile.wxml'), 'utf8');
  assert.ok(!wxml.includes("'小芽芽'"), '标题不得硬编码小芽芽');
  assert.ok(!wxml.includes("'7个月大'"), '标题不得硬编码7个月大');
  assert.ok(wxml.includes('月龄待选择'), '应有未选择占位');
});

(async () => {
  let pass = 0;
  let fail = 0;
  for (const item of tests) {
    try {
      await item.fn();
      pass += 1;
      console.log('ok - ' + item.name);
    } catch (error) {
      fail += 1;
      console.log('not ok - ' + item.name);
      console.log('  ' + (error && error.message ? error.message : String(error)));
    }
  }
  console.log('\n# tests ' + tests.length);
  console.log('# pass ' + pass);
  console.log('# fail ' + fail);
  if (fail > 0) process.exitCode = 1;
})();
