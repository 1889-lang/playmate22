/**
 * 真机体验问题修复的回归测试（不依赖微信运行时）
 *
 * 覆盖：
 *   1) 拍立得查看模式：多图索引钳制、查看模式不触发落库
 *   2) storage.saveFootprint：同 id 幂等 + 返回真实写入结果
 *   3) redeem-api：HTTP 400 还原为服务端业务文案
 *   4) activity-cover：7 个举报活动能映射到真实素材；无素材保持空
 *   5) calendar 分组：同一活动当天的多条足迹进入同一组 records
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

/** 最小 CommonJS 加载器（带 wx 桩） */
function createLoader(wxStub) {
  const cache = {};
  function load(file) {
    if (cache[file]) return cache[file].exports;
    const module = { exports: {} };
    cache[file] = module;
    const dir = path.dirname(file);
    function req(p) {
      let target = path.resolve(dir, p);
      if (!fs.existsSync(target)) target += '.js';
      return load(target);
    }
    const sandbox = {
      module,
      exports: module.exports,
      require: req,
      console,
      wx: wxStub,
      App: () => {},
      Page: (def) => { sandbox.__page = def; },
      Component: (def) => { sandbox.__component = def; },
      getApp: () => ({ globalData: {} }),
    };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    if (sandbox.__page) module.exports = sandbox.__page;
    if (sandbox.__component) module.exports = sandbox.__component;
    return module.exports;
  }
  return load;
}

function baseWx(overrides) {
  const store = {};
  return Object.assign({
    getStorageSync: (k) => store[k],
    setStorageSync: (k, v) => { store[k] = v; },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    request: () => {},
    showToast: () => {},
    showModal: () => {},
    __store: store,
  }, overrides || {});
}

/* ------------------------- 1. 拍立得查看模式 ------------------------- */

test('拍立得：查看模式按 initialIndex 定位，越界自动钳制', () => {
  const load = createLoader(baseWx());
  const def = load(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'));
  const records = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  function makeCtx(initialIndex) {
    const ctx = {
      data: {
        mode: 'view',
        records,
        initialIndex,
        currentIndex: 0,
        selectedMood: { emoji: '😍', text: '开心' },
      },
      setData(patch) { Object.assign(this.data, patch); },
      triggerEvent() {},
    };
    Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });
    return ctx;
  }

  const observer = def.observers['visible, records, initialIndex, mode'];

  const c0 = makeCtx(0);
  observer.call(c0, true);
  assert.strictEqual(c0.data.currentIndex, 0);

  const c2 = makeCtx(2);
  observer.call(c2, true);
  assert.strictEqual(c2.data.currentIndex, 2);

  const cHigh = makeCtx(99);
  observer.call(cHigh, true);
  assert.strictEqual(cHigh.data.currentIndex, 2, '超出上限钳制到最后一张');

  const cNeg = makeCtx(-5);
  observer.call(cNeg, true);
  assert.strictEqual(cNeg.data.currentIndex, 0, '负值钳制到第一张');
});

test('拍立得：查看模式关闭只发事件，不回传照片/心情（不触发落库）', () => {
  const load = createLoader(baseWx());
  const def = load(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'));
  let payload = null;
  const ctx = {
    data: { mode: 'view', records: [{ id: 'a' }], currentIndex: 0, customPhoto: 'x.jpg' },
    triggerEvent: (name, detail) => { payload = { name, detail }; },
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });
  def.methods.handleClose.call(ctx);
  assert.strictEqual(payload.name, 'close');
  assert.strictEqual(payload.detail.mode, 'view');
  assert.ok(!('customPhoto' in payload.detail), '查看模式不得回传 customPhoto');
});

test('拍立得：选图结束后的幽灵点击不会关闭弹层，且只有遮罩本身能关闭', () => {
  const load = createLoader(baseWx());
  const def = load(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'));
  let closed = 0;
  const ctx = {
    data: { mode: 'create', customPhoto: '', selectedMood: { emoji: '😍', text: '开心' } },
    triggerEvent: () => { closed += 1; },
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });

  const overlayTap = { target: { id: 'polaroidOverlay' } };

  // 1) 选图返回 1.2s 内：即使点在遮罩上也不关
  ctx._lastMediaAt = Date.now();
  def.methods.handleOverlayTap.call(ctx, overlayTap);
  assert.strictEqual(closed, 0, '刚选完图不应被关闭');

  // 2) 选图在途（chooseMedia 未回调）：任何点击都不关
  ctx._lastMediaAt = Date.now() - 5000;
  ctx._choosingPhoto = true;
  def.methods.handleOverlayTap.call(ctx, overlayTap);
  assert.strictEqual(closed, 0, '选图请求在途时不应被关闭');
  ctx._choosingPhoto = false;

  // 3) 点在卡片内部子元素（id 不是遮罩）：不关
  def.methods.handleOverlayTap.call(ctx, { target: { id: '' } });
  assert.strictEqual(closed, 0, '非遮罩主体的点击不得关闭弹层');

  // 4) 间隔足够 + 点在遮罩本身：正常关闭，且只关一次
  ctx._lastMediaAt = Date.now() - 3000;
  def.methods.handleOverlayTap.call(ctx, overlayTap);
  assert.strictEqual(closed, 1, '间隔足够后遮罩点击仍可关闭');
  def.methods.handleOverlayTap.call(ctx, overlayTap);
  assert.strictEqual(closed, 1, '同一次打开只允许关闭一次');
});

/* ------------------------- 2. 本地落库幂等 ------------------------- */

test('storage.saveFootprint：同 id 重复保存不产生重复足迹，并返回写入结果', () => {
  const wx = baseWx();
  // 预置一条已有记录：storage 在「空存储」时会注入演示种子，这里避免干扰断言
  wx.__store.companion_footprints = [{ id: 'existing', date: '2026-11-15', activityTitle: '已有记录' }];
  const load = createLoader(wx);
  const storage = load(path.join(ROOT, 'utils/storage.js'));

  const rec = { id: 'footprint_1', date: '2026-11-16', activityTitle: '测试活动' };
  assert.strictEqual(storage.saveFootprint(rec), true);
  assert.strictEqual(storage.getAllFootprints().length, 2);
  assert.strictEqual(storage.saveFootprint(rec), true, '重复保存视为已存在，仍返回 true');
  assert.strictEqual(storage.getAllFootprints().length, 2, '不应出现两条同 id 记录');

  assert.strictEqual(storage.saveFootprint({}), false, '缺少 id 的记录不写入');
  assert.strictEqual(storage.getAllFootprints().length, 2);
});

/* ------------------------- 3. 兑换码错误映射 ------------------------- */

test('redeem-api：HTTP 400 校验失败透出中文业务提示，而不是 HTTP 400', async () => {
  const wx = baseWx();
  const load = createLoader(wx);
  // 直接替换 user-request 的返回，模拟后端 400 VALIDATION_ERROR
  const modulePath = path.join(ROOT, 'utils/redeem-api.js');
  const src = fs.readFileSync(modulePath, 'utf8')
    .replace("require('./user-request')", 'require(\'./__stub-user-request\')');
  const stubPath = path.join(ROOT, 'utils/__stub-user-request.js');
  fs.writeFileSync(stubPath, 'module.exports = { userRequest: () => Promise.resolve(' +
    JSON.stringify({
      ok: false,
      data: null,
      error: {
        type: 'http',
        statusCode: 400,
        message: 'HTTP 400',
        body: { code: 'VALIDATION_ERROR', message: '请求参数校验失败' },
      },
    }) + ') };');
  try {
    const mod = { exports: {} };
    const sandbox = { module: mod, exports: mod.exports, require: (p) => load(path.join(ROOT, 'utils', p.replace('./', '') + '.js')), console };
    vm.runInNewContext(src, sandbox, { filename: modulePath });
    const res = await sandbox.module.exports.redeem('abc');
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.error.code, 'VALIDATION_ERROR');
    assert.ok(res.error.message.indexOf('HTTP') < 0, '不得把 HTTP 400 直接抛给用户');
    assert.ok(res.error.message.indexOf('兑换码格式不正确') >= 0, '应给出明确业务提示');
  } finally {
    try { fs.unlinkSync(stubPath); } catch (e) {}
  }
});

test('redeem-api：已使用的码显示业务文案', async () => {
  const load = createLoader(baseWx());
  const modulePath = path.join(ROOT, 'utils/redeem-api.js');
  const src = fs.readFileSync(modulePath, 'utf8')
    .replace("require('./user-request')", 'require(\'./__stub-user-request2\')');
  const stubPath = path.join(ROOT, 'utils/__stub-user-request2.js');
  fs.writeFileSync(stubPath, 'module.exports = { userRequest: () => Promise.resolve(' +
    JSON.stringify({
      ok: false,
      data: null,
      error: { type: 'http', statusCode: 409, message: 'HTTP 409', body: { code: 'REDEEM_CODE_USED', message: '该兑换码已被使用' } },
    }) + ') };');
  try {
    const mod = { exports: {} };
    const sandbox = { module: mod, exports: mod.exports, require: (p) => load(path.join(ROOT, 'utils', p.replace('./', '') + '.js')), console };
    vm.runInNewContext(src, sandbox, { filename: modulePath });
    const res = await sandbox.module.exports.redeem('PM-AAAA-AAAA-AAAA');
    assert.strictEqual(res.error.message, '该兑换码已被使用');
  } finally {
    try { fs.unlinkSync(stubPath); } catch (e) {}
  }
});

/* ------------------------- 4. 七个活动封面 ------------------------- */

test('activity-cover：7 个举报活动全部映射到真实素材，无素材保持空', () => {
  const load = createLoader(baseWx());
  const cover = load(path.join(ROOT, 'utils/activity-cover.js'));
  const expected = {
    'act-07': 'drum_rhythm_detail.png',
    'act-09': 'vocal_imitation_detail.png',
    'act-11': 'animal_sounds_detail.png',
    'act-12': 'handkerchief_pull_detail.png',
    'act-13': 'foot_discovery_detail.png',
    'act-16': 'soft_block_mover_detail.png',
    'act-18': 'hand_clapping_detail.png',
  };
  const assetUrl = load(path.join(ROOT, 'utils/asset-url.js'));
  Object.keys(expected).forEach((id) => {
    const got = cover.guessCoverPath({ id });
    assert.strictEqual(got, '/assets/activities/' + expected[id], id + ' 映射错误');
    // D10 方案 A：素材已外置到服务器，本地不再保留文件，
    // 改为校验相对路径能被正确解析为远程 HTTPS URL（不发真实网络请求）
    assert.strictEqual(
      assetUrl.resolveAssetUrl(got),
      'https://api.wanmate.cn/assets/activities/' + expected[id],
      expected[id] + ' 未解析为远程 URL'
    );
  });
  assert.strictEqual(cover.guessCoverPath({ id: 'act-52', title: '讲短故事与三字词组串联' }), '', '无素材不得伪造');
});

test('activity-api：服务器未返回封面时也能补齐为可渲染 URL', () => {
  const load = createLoader(baseWx());
  const api = load(path.join(ROOT, 'utils/activity-api.js'));
  const merged = api.mergeActivityDetail({ id: 'act-12', title: '彩色手绢抽抽乐', ageRange: '6-8个月', category: '认知', duration: '5分钟' });
  assert.strictEqual(merged.coverImage, 'https://api.wanmate.cn/assets/activities/handkerchief_pull_detail.png');
});

/* ------------------------- 5. 足迹分组多图 ------------------------- */

test('足迹分组：同一活动当天的多条记录进入同一组 records', () => {
  const wx = baseWx();
  wx.__store.companion_footprints = [
    { id: 'f1', date: '2026-11-16', activityTitle: '拍拍鼓与节奏律动', durationMinutes: 5, coverImage: 'x1' },
    { id: 'f2', date: '2026-11-16', activityTitle: '拍拍鼓与节奏律动', durationMinutes: 6, coverImage: 'x2' },
    { id: 'f3', date: '2026-11-16', activityTitle: '认识我的小脚丫', durationMinutes: 4, coverImage: 'x3' },
  ];
  const load = createLoader(wx);
  const page = load(path.join(ROOT, 'pages/calendar/calendar.js'));

  const ctx = {
    data: JSON.parse(JSON.stringify(page.data)),
    setData(patch) { Object.assign(this.data, patch); },
    getTabBar: () => null,
  };
  Object.keys(page).forEach((k) => {
    if (typeof page[k] === 'function') ctx[k] = page[k].bind(ctx);
  });
  ctx.refreshCalendarAndRecords();

  const groups = ctx.data.groupedRecords;
  assert.strictEqual(groups.length, 1, '同一天只应有一组');
  const drum = groups[0].activities.find((a) => a.activityId === '拍拍鼓与节奏律动');
  assert.ok(drum, '应包含拍拍鼓分组');
  assert.strictEqual(drum.records.length, 2, '同一活动两条记录都应进入 records');
  assert.strictEqual(drum.totalCount, 2);

  // 只读查看：打开后不得写入任何数据
  const before = JSON.stringify(wx.__store.companion_footprints);
  ctx.openPolaroidModal({ currentTarget: { dataset: { gi: '0', ai: '0' } } });
  assert.strictEqual(ctx.data.polaroidRecords.length, drum.records.length);
  ctx.closePolaroidModal();
  assert.strictEqual(JSON.stringify(wx.__store.companion_footprints), before, '查看历史不得修改原记录');
  assert.strictEqual(ctx.data.isPolaroidOpen, false);
});
