const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLoader } = require('./helpers/mini-loader.cjs');
const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function wxStub() {
  const store = {};
  return {
    getStorageSync: (k) => store[k] || '', setStorageSync: (k, v) => { store[k] = v; },
    removeStorageSync: (k) => { delete store[k]; }, showToast() {}, showLoading() {}, hideLoading() {},
    getSystemInfoSync: () => ({ pixelRatio: 2 }), canvasToTempFilePath(o) { o.success({ tempFilePath: '/tmp/p2.png' }); },
    saveImageToPhotosAlbum(o) { o.success(); }, navigateBack() {}, getPrivacySetting(o) { o.success({ needAuthorization: false }); }
  };
}

function setup(options = {}) {
  const wx = wxStub();
  const load = createLoader(wx, {});
  const reportData = load(path.join(ROOT, 'utils/report-data.js'));
  const reportCanvas = load(path.join(ROOT, 'utils/report-canvas.js'));
  const calls = { consent: 0, generate: 0, revoke: 0, payload: null, render: 0, save: 0 };
  const record = options.noRecord ? null : { id: 'fp-1', activityId: 'act-11', activityTitle: '纸上声音', date: '2026-12-03' };
  const ai = {
    getConsent() { calls.consent += 1; return Promise.resolve({ ok: true, active: options.consent === true }); },
    grantConsent() { return Promise.resolve({ ok: options.grantOk !== false }); },
    revokeConsent() { calls.revoke += 1; return Promise.resolve({ ok: true }); },
    generate(id, observation) { calls.generate += 1; calls.payload = { activityId: id, observation }; return options.generateError ? Promise.reject(new Error('offline')) : Promise.resolve({ ok: options.generateOk !== false, growthNote: '这次一起轻松玩一会儿，跟着宝宝当下的反应来，想停就停。', source: 'mock' }); }
  };
  const stubs = {
    '../../utils/storage': { getFootprintsForScope: () => record ? [record] : [] },
    '../../utils/report-data': reportData,
    '../../utils/report-store': { getCurrentScope: () => 'u:test', getObservation: () => options.observation || '', saveObservation: () => true },
    '../../utils/report-canvas': Object.assign({}, reportCanvas, { loadImage: () => Promise.resolve(null), render() { calls.render += 1; } }),
    '../../utils/privacy': { getPrivacySetting: () => Promise.resolve({ needAuthorization: false }), openPrivacyContract() {} },
    '../../utils/auth': { getSession: () => ({ loggedIn: options.loggedIn !== false }) },
    '../../utils/report-ai': ai
  };
  let def;
  vm.runInNewContext(read('pages/report/report.js'), {
    module: { exports: {} }, wx, Page: (d) => { def = d; }, console, setTimeout, clearTimeout,
    require(p) { if (!(p in stubs)) throw new Error('unexpected require ' + p); return stubs[p]; }
  });
  const page = Object.assign({}, def);
  page.data = Object.assign({}, def.data);
  page.setData = function (patch) { Object.assign(this.data, patch); };
  const canvas = { width: 0, height: 0, getContext: () => ({ scale() {} }) };
  page.createSelectorQuery = () => ({ select() { return this; }, fields() { return this; }, exec(cb) { cb([{ node: canvas }]); } });
  page.onLoad({ fid: 'fp-1' });
  return { page, calls, wx };
}
const tick = () => new Promise((r) => setImmediate(r));

test('无活动记录不调用授权或AI接口', async () => {
  const s = setup({ noRecord: true });
  await tick();
  assert.equal(s.page.data.blocked, true);
  assert.equal(s.calls.consent, 0);
  s.page.handleAiGenerate();
  assert.equal(s.calls.generate, 0);
});

test('无授权仅展示主动勾选协议，不生成；同意后带观察生成', async () => {
  const s = setup({ observation: '宝宝伸手按了一下' });
  await tick();
  s.page.handleAiGenerate();
  assert.equal(s.page.data.showAiConsentModal, true);
  assert.equal(s.page.data.aiAgreementChecked, false);
  s.page.handleAgreeAiConsent();
  assert.equal(s.calls.generate, 0);
  s.page.handleAiAgreementChange({ detail: { value: true } });
  s.page.handleAgreeAiConsent();
  await tick();
  assert.equal(s.calls.generate, 1);
  assert.deepEqual(s.calls.payload, { activityId: 'act-11', observation: '宝宝伸手按了一下' });
  assert.equal(s.page.data.model.altPlayText, reportAlt(s.page.data.model.activityId));
  assert.equal(s.page.data.model.observation, '宝宝伸手按了一下');
  assert.equal(s.page.data.aiNoteSource, 'mock');
});
function reportAlt() { return setupSafeAlt(); }
function setupSafeAlt() {
  const wx = wxStub();
  return createLoader(wx, {})(path.join(ROOT, 'utils/report-altplay.js')).getWhitelistedText('act-11');
}

test('AI失败自动回退P1本地文案，保存与分享继续可用', async () => {
  const s = setup({ consent: true, generateError: true });
  await tick();
  const local = s.page.data.model.companionNote;
  s.page.handleAiGenerate();
  await tick();
  assert.equal(s.page.data.model.companionNote, local);
  assert.match(s.page.data.aiMessage, /本地陪伴小记/);
  s.page.handleSave();
  await tick();
  assert.equal(s.calls.render, 1);
  const share = s.page.onShareAppMessage();
  assert.equal(share.path, '/pages/index/index');
  assert.equal(JSON.stringify(share).includes('观察'), false);
});

test('撤回授权后清空AI文案并恢复本地模型', async () => {
  const s = setup({ consent: true });
  await tick();
  const local = s.page.data.model.companionNote;
  s.page.handleAiGenerate();
  await tick();
  assert.notEqual(s.page.data.model.companionNote, local);
  s.page.handleRevokeAiConsent();
  await tick();
  assert.equal(s.calls.revoke, 1);
  assert.equal(s.page.data.aiConsentActive, false);
  assert.equal(s.page.data.model.companionNote, local);
});

test('修改观察使旧AI文案失效，不把旧结论套到新观察', async () => {
  const s = setup({ consent: true });
  await tick();
  s.page.handleAiGenerate();
  await tick();
  s.page.onObservationInput({ detail: { value: '新的观察' } });
  assert.equal(s.page.data.aiNoteSource, '');
  assert.match(s.page.data.aiMessage, /重新生成/);
});

test('report-ai 只提交白名单字段且只接受显式配置来源', async () => {
  const sent = [];
  const wx = { request(o) { sent.push(o); o.success({ statusCode: 200, data: { growthNote: '12345678', source: 'mock' } }); } };
  const requestFn = (o) => { sent.push(o); return Promise.resolve({ ok: true, data: { growthNote: '12345678', source: 'mock' } }); };
  requestFn.request = requestFn;
  const load = createLoader(wx, {
    [path.join(ROOT, 'utils/request.js')]: requestFn,
    [path.join(ROOT, 'utils/auth.js')]: { getSession: () => ({ loggedIn: true }) }
  });
  const ai = load(path.join(ROOT, 'utils/report-ai.js'));
  const res = await ai.generate('act-11', '观察');
  assert.equal(res.ok, true);
  assert.deepEqual(sent[0].data, { activityId: 'act-11', observation: '观察' });
  const src = read('utils/report-ai.js');
  assert.equal(/api[_-]?key|secret|sk-/i.test(src), false);
  assert.equal(/babyName|birthday|avatar|nickname|userId/.test(src), false);
});

test('report-ai 接受显式配置的服务端来源，拒绝未知来源', async () => {
  function loadWithSource(source) {
    const requestFn = () => Promise.resolve({
      ok: true,
      data: { growthNote: '这次一起轻松玩一会儿，跟着宝宝当下的反应来，想停就停。', source },
    });
    const load = createLoader(wxStub(), {
      [path.join(ROOT, 'utils/request.js')]: requestFn,
      [path.join(ROOT, 'utils/auth.js')]: { getSession: () => ({ loggedIn: true }) }
    });
    return load(path.join(ROOT, 'utils/report-ai.js'));
  }

  const bailian = await loadWithSource('bailian').generate('act-11', '观察');
  assert.equal(bailian.ok, true);
  assert.equal(bailian.source, 'bailian');

  const compatible = await loadWithSource('openai-compatible').generate('act-11', '观察');
  assert.equal(compatible.ok, true);
  assert.equal(compatible.source, 'openai-compatible');

  const unknown = await loadWithSource('unknown-paid-provider').generate('act-11', '观察');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.growthNote, '');
});

test('小报页面区分 Mock 标识与服务端模型来源', () => {
  const wxml = read('pages/report/report.wxml');
  assert.ok(wxml.indexOf("aiNoteSource === 'mock'") > 0);
  assert.ok(wxml.indexOf('当前为 Mock 测试文案，不是真实 AI 结果') > 0);
  assert.ok(wxml.indexOf('wx:elif="{{aiNoteSource}}"') > 0);
  assert.ok(wxml.indexOf('当前为服务端模型文案，不是 Mock') > 0);
});
