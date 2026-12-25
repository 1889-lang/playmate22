/**
 * 成长小报 P1 回归测试（真实加载 utils 实现，不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/report-p1.test.cjs
 *
 * 覆盖实施命令「四、必须完成的测试」15 个场景：
 *   1 有活动+有照片+有观察      2 有活动+有照片+无观察
 *   3 有活动+无照片+有观察      4 有活动+无照片+无观察
 *   5 活动未通过下次玩法白名单   6 活动信息缺失 / 历史活动无法关联
 *   7 长活动名称与长观察文字     8 活动封面网络加载失败
 *   9 用户拒绝相册授权          10 用户保存小报成功
 *  11 从足迹卡片进入不误触原事件 12 不同账号观察内容隔离
 *  13 退出登录 / 切换账号不串用 14 分享内容不含照片、观察、昵称、成长记录
 *  15 原有足迹浏览、记录、删除功能不受影响
 *
 * 另含：白名单与真实 activities.js 逐字比对、不接 AI / 无网络请求、
 * Canvas 设计尺寸、存储 key 独立、防抖、照片不持久化等附加断言。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const P = (f) => path.resolve(ROOT, f);
const read = (f) => fs.readFileSync(P(f), 'utf8');

const REPORT_WXML = read('pages/report/report.wxml');
const REPORT_JS = read('pages/report/report.js');
const REPORT_WXSS = read('pages/report/report.wxss');
const CAL_WXML = read('pages/calendar/calendar.wxml');
const CAL_JS = read('pages/calendar/calendar.js');
const CAL_WXSS = read('pages/calendar/calendar.wxss');
const APP_JSON = read('app.json');
const POLAROID_WXML = read('components/polaroid-modal/polaroid-modal.wxml');

/* ------------------------------------------------------------------ *
 * 真实活动数据（vm 沙盒读 CommonJS，与历次全库核查同一手法）
 * ------------------------------------------------------------------ */
function loadActivities() {
  const sandbox = { module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(read('data/activities.js'), sandbox);
  return sandbox.module.exports.INITIAL_ACTIVITIES;
}
const ALL_ACTIVITIES = loadActivities();
const BY_ID = {};
ALL_ACTIVITIES.forEach((a) => { BY_ID[a.id] = a; });
const APPROVED = ALL_ACTIVITIES.filter((a) => a.reviewStatus === 'approved');

/* ------------------------------------------------------------------ *
 * wx 桩：可记录调用、可控相册授权结果
 * ------------------------------------------------------------------ */
function makeWx() {
  const store = {};
  const calls = {
    toasts: [], modals: [], openSetting: 0, navigateTo: [], showLoading: 0,
    hideLoading: 0, canvasToTempFilePath: 0, saveImageToPhotosAlbum: 0,
    chooseMedia: 0
  };
  const wx = {
    _store: store,
    _calls: calls,
    _denyAlbum: false,
    _mediaPath: '/tmp/chosen_photo.jpg',
    getStorageSync(k) {
      return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : '';
    },
    setStorageSync(k, v) { store[k] = v; },
    removeStorageSync(k) { delete store[k]; },
    showToast(o) { calls.toasts.push((o && o.title) || ''); },
    showModal(o) {
      calls.modals.push(o || {});
      if (o && o.success) o.success({ confirm: true, cancel: false });
    },
    openSetting() { calls.openSetting += 1; },
    showLoading() { calls.showLoading += 1; },
    hideLoading() { calls.hideLoading += 1; },
    navigateTo(o) { calls.navigateTo.push((o && o.url) || ''); },
    switchTab() {},
    navigateBack() {},
    getSystemInfoSync() { return { pixelRatio: 2 }; },
    canvasToTempFilePath(o) {
      calls.canvasToTempFilePath += 1;
      if (o && o.success) o.success({ tempFilePath: '/tmp/report_export.png' });
    },
    saveImageToPhotosAlbum(o) {
      calls.saveImageToPhotosAlbum += 1;
      if (wx._denyAlbum) {
        if (o && o.fail) o.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' });
      } else if (o && o.success) {
        o.success();
      }
    },
    chooseMedia(o) {
      calls.chooseMedia += 1;
      if (o && o.success) o.success({ tempFiles: [{ tempFilePath: wx._mediaPath }] });
      if (o && o.complete) o.complete();
    },
    getPrivacySetting(o) {
      if (o && o.success) o.success({ needAuthorization: false });
    },
    openPrivacyContract() {}
  };
  return wx;
}

/* ------------------------------------------------------------------ *
 * Canvas 桩：真实 computeLayout / render / wrapLines，仅替换 loadImage
 * ------------------------------------------------------------------ */
function makeCtx() {
  const noop = () => {};
  return {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
    fillRect: noop, fillText: noop, strokeRect: noop, beginPath: noop,
    moveTo: noop, lineTo: noop, arcTo: noop, closePath: noop, clip: noop,
    save: noop, restore: noop, drawImage: noop, stroke: noop, scale: noop,
    fill: noop,
    measureText: (s) => ({ width: String(s === undefined || s === null ? '' : s).length * 7 })
  };
}
function makeCanvasNode() {
  const ctx = makeCtx();
  return { width: 0, height: 0, getContext: () => ctx, _ctx: ctx };
}
function makeQuery(canvasNode) {
  const q = {
    select() { return q; },
    fields() { return q; },
    exec(cb) { cb([{ node: canvasNode }]); }
  };
  return q;
}
function tick(n) {
  return new Promise((resolve) => {
    let i = 0;
    const max = n || 8;
    const step = () => { i += 1; if (i >= max) resolve(); else setImmediate(step); };
    setImmediate(step);
  });
}

/* ------------------------------------------------------------------ *
 * 加载 report-data（真实实现；只桩掉其 3 个外部依赖）
 * ------------------------------------------------------------------ */
function makeDataEnv(wx) {
  let activities = BY_ID;
  const activityApiStub = {
    findLocalById: (id) => activities[String(id)] || null
  };
  const profileStub = { getProfile: () => ({ name: '小满' }) };
  const coverStub = { resolveCoverUrl: () => '/assets/activities/paper_sound_detail.png' };
  const load = createLoader(wx, {
    [P('utils/activity-api.js')]: activityApiStub,
    [P('utils/profile-store.js')]: profileStub,
    [P('utils/activity-cover.js')]: coverStub
  });
  return {
    reportData: load(P('utils/report-data.js')),
    reportAltplay: load(P('utils/report-altplay.js')),
    setActivities: (a) => { activities = a; }
  };
}

/* ------------------------------------------------------------------ *
 * 加载 report 页面定义（vm 捕获 Page()）
 * ------------------------------------------------------------------ */
function loadPageDef(wx, env, opts) {
  const o = opts || {};
  const storageStub = { getFootprintsForScope: () => o.records || [] };
  const defaultStore = {
    DRAFT_KEY: 'pm_report_draft_v1',
    getCurrentScope: () => o.scope || 'guest',
    getObservation: () => o.observation || '',
    saveObservation: () => true,
    clearObservation: () => true
  };
  const storeStub = o.storeStub || defaultStore;
  const canvasReal = createLoader(wx, {})(P('utils/report-canvas.js'));
  const canvasStub = Object.assign({}, canvasReal, {
    loadImage: () => Promise.resolve(null)
  });
  const privacyStub = {
    getPrivacySetting: () => Promise.resolve({ needAuthorization: false }),
    openPrivacyContract: () => {}
  };
  const authStub = { getSession: () => ({ loggedIn: false, userId: '' }) };
  const aiStub = {
    getConsent: () => Promise.resolve({ ok: false, active: false }),
    grantConsent: () => Promise.resolve({ ok: false }),
    revokeConsent: () => Promise.resolve({ ok: false }),
    generate: () => Promise.resolve({ ok: false })
  };
  const map = {
    '../../utils/storage': storageStub,
    '../../utils/report-data': env.reportData,
    '../../utils/report-store': storeStub,
    '../../utils/report-canvas': canvasStub,
    '../../utils/privacy': privacyStub,
    '../../utils/auth': authStub,
    '../../utils/report-ai': aiStub
  };
  let def = null;
  const sandbox = {
    module: { exports: {} }, exports: {},
    wx,
    Page: (d) => { def = d; },
    getApp: () => ({ globalData: {} }),
    require: (p) => {
      if (!Object.prototype.hasOwnProperty.call(map, p)) {
        throw new Error('unexpected require: ' + p);
      }
      return map[p];
    },
    console, setTimeout, clearTimeout
  };
  vm.runInNewContext(REPORT_JS, sandbox, { filename: 'report.js' });
  return { def, storageStub, storeStub, canvasStub, privacyStub, canvasReal };
}
function instantiate(built, wx, canvasNode) {
  const page = Object.assign({}, built.def);
  page.data = Object.assign({}, built.def.data || {});
  page.setData = function (patch) { Object.assign(page.data, patch); };
  const node = canvasNode || makeCanvasNode();
  page.createSelectorQuery = () => makeQuery(node);
  return page;
}
function makeScenario(opts) {
  const wx = makeWx();
  const env = makeDataEnv(wx);
  env.setActivities(opts.activities || BY_ID);
  // 页面通过 storage.getFootprintsForScope() 读足迹，必须把该记录注入桩
  const pageOpts = Object.assign({}, opts, { records: opts.records || [opts.record] });
  const built = loadPageDef(wx, env, pageOpts);
  const page = instantiate(built, wx);
  page.onLoad({ fid: encodeURIComponent(opts.record.id) });
  return { wx, env, built, page };
}
const REC = (over) => Object.assign({
  id: 'fp_1700000000001',
  activityId: 'act-11',
  activityTitle: '会发声的布书',
  date: '2026-11-20',
  timestamp: 1700000000000
}, over || {});

/* ================================================================== *
 * 1~4：四种「照片 × 观察」组合
 * ================================================================== */
test('场景1 有活动+有照片+有观察：模型完整、观察原文照录、不编造宝宝行为', async () => {
  const obs = '今天我们一起看了布书，宝宝伸手按了一下发声键。';
  const s = makeScenario({ record: REC(), observation: obs });
  const m = s.page.data.model;
  assert.equal(s.page.data.blocked, false);
  assert.equal(m.ok, true);
  assert.equal(m.observation, obs, '观察必须原文照录');
  assert.equal(m.activityTitle, s.env.reportData.truncate(BY_ID['act-11'].title, 32));
  assert.equal(m.hasActivity, true);
  assert.equal(m.isApproved, true);
  assert.ok(m.altPlayText.length > 0, 'act-11 在白名单中');
  assert.ok(m.companionNote.length > 0);
  assert.equal(s.env.reportData.containsForbiddenAssertion(m.companionNote), false);
  assert.ok(!/AI|智能分析|分析结果|生成/.test(m.companionNote), '陪伴小记不得出现 AI 字样');
  assert.equal(m.ageRange, undefined, '不得把活动月龄/当前月龄带进小报');
  assert.equal(m.profileMonths, undefined);
  assert.equal(m.dateText, '11月20日');

  // 照片只在页面内存，不落 storage、不进足迹
  s.wx._mediaPath = '/tmp/baby_photo_001.jpg';
  s.page.handleChoosePhoto();
  await tick(4); // 隐私闸门走 Promise.then，需让微任务跑完
  assert.equal(s.page.data.photoPath, '/tmp/baby_photo_001.jpg');
  assert.equal(s.page._photoPath, '/tmp/baby_photo_001.jpg');
  assert.equal(s.wx._store['companion_footprints'], undefined, '不得写回足迹');
  assert.ok(JSON.stringify(s.wx._store).indexOf('baby_photo_001') < 0, '照片不得持久化');
  assert.ok(JSON.stringify(s.page.data.model).indexOf('baby_photo_001') < 0, '照片不得进模型');
});

test('场景2 有活动+有照片+无观察：不渲染观察模块，仍生成陪伴小记', () => {
  const s = makeScenario({ record: REC(), observation: '' });
  const m = s.page.data.model;
  assert.equal(m.ok, true);
  assert.equal(m.observation, '');
  assert.ok(REPORT_WXML.indexOf('wx:if="{{model.observation}}"') > 0, '观察模块须条件渲染');
  assert.ok(m.companionNote.length > 0);
  assert.ok(m.companionNote.indexOf('宝宝') < 0, '无观察时不得出现宝宝行为描述');
  assert.equal(s.env.reportData.containsForbiddenAssertion(m.companionNote), false);
});

test('场景3 有活动+无照片+有观察：观察原文照录，封面可回退', () => {
  const obs = '他把布书翻了两页，指着小鸭子。';
  const s = makeScenario({ record: REC(), observation: obs });
  assert.equal(s.page.data.photoPath, '');
  assert.equal(s.page._photoPath, '');
  assert.equal(s.page.data.model.observation, obs);
  assert.ok(s.page.data.model.coverUrl.length > 0, '有活动时应有封面回退来源');
  // 无照片时封面失败 → 预览切换为纯色占位
  s.page.onImageError();
  assert.equal(s.page.data.coverFailed, true);
  assert.ok(REPORT_WXML.indexOf('preview-photo-empty') > 0);
});

test('场景4 有活动+无照片+无观察：基础版仍可生成，固定 4 模块都在', () => {
  const s = makeScenario({ record: REC(), observation: '' });
  const m = s.page.data.model;
  assert.equal(m.ok, true);
  assert.equal(m.observation, '');
  assert.equal(s.page.data.photoPath, '');
  assert.ok(m.title.length > 0);
  assert.ok(m.activityTitle.length > 0);
  assert.ok(m.companionNote.length > 0);
  assert.ok(m.dateText.length > 0);
  // 标题 / 活动回顾 / 陪伴小记 / 品牌 均无条件渲染
  assert.ok(REPORT_WXML.indexOf('{{model.title}}') > 0);
  assert.ok(REPORT_WXML.indexOf('{{model.companionNote}}') > 0);
  assert.ok(REPORT_WXML.indexOf('brand-row') > 0);
  assert.ok(REPORT_WXML.indexOf('wx:if="{{model.altPlayText}}"') > 0);
});

/* ================================================================== *
 * 5~6：白名单未通过 / 活动关联不到
 * ================================================================== */
test('场景5 活动未通过下次玩法白名单：整块隐藏，且不自动清洗原文', () => {
  // act-05 是 approved，但原文混入内部编审备注，按规则整条排除
  const s5 = makeScenario({ record: REC({ activityId: 'act-05' }), observation: '' });
  assert.equal(s5.page.data.model.isApproved, true);
  assert.equal(s5.page.data.model.altPlayText, '');
  assert.equal(s5.env.reportAltplay.getWhitelistedText('act-05'), '');
  assert.ok(s5.env.reportAltplay.EXCLUDED['act-05']);

  // 未审核活动（act-87）连 subtitle / category 都不展示
  const s87 = makeScenario({ record: REC({ activityId: 'act-87' }), observation: '' });
  assert.equal(s87.page.data.model.isApproved, false);
  assert.equal(s87.page.data.model.altPlayText, '');
  assert.equal(s87.page.data.model.subtitle, '');
  assert.equal(s87.page.data.model.category, '');
  assert.ok(REPORT_WXML.indexOf('wx:if="{{model.altPlayText}}"') > 0, '空文案必须隐藏模块');

  // 白名单是硬编码常量，不含通用正则清洗
  const altSrc = read('utils/report-altplay.js');
  assert.ok(altSrc.indexOf('WHITELIST') > 0);
  assert.ok(!/replace\s*\(\s*\//.test(altSrc), '不得对 alternativePlay 做正则批量清洗');
  assert.ok(!/activities\.js'\)/.test(altSrc), '白名单不得运行时自动读取活动库');
});

test('场景6 活动信息缺失 / 历史活动无法关联：只显示历史原始标题', () => {
  const s = makeScenario({
    activities: {},
    record: REC({ activityId: 'act-999', activityTitle: '旧版亲子小游戏' })
  });
  const m = s.page.data.model;
  assert.equal(m.ok, true);
  assert.equal(m.hasActivity, false);
  assert.equal(m.activityTitle, '旧版亲子小游戏');
  assert.equal(m.subtitle, '');
  assert.equal(m.category, '');
  assert.equal(m.altPlayText, '');
  assert.equal(m.companionNote, s.env.reportData.COMPANION_NOTE_NO_ACTIVITY);
  assert.ok(m.companionNote.indexOf('旧版亲子小游戏') < 0);

  // 记录不存在时给占位，不生成无意义小报
  const blocked = makeScenario({ record: REC(), activities: BY_ID });
  blocked.page._fid = 'not_exist';
  blocked.page._build();
  assert.equal(blocked.page.data.blocked, true);
  assert.ok(REPORT_WXML.indexOf('这条记录不在这台设备上') > 0);
});

/* ================================================================== *
 * 7~8：长文本 / 封面加载失败
 * ================================================================== */
test('场景7 长活动名称和长观察文字：截断、换行受限且不溢出画布', () => {
  const longTitle = '这是一个特别长的活动名称用来验证小报标题与活动回顾的换行与截断能力'.repeat(3);
  const longObs = '今天宝宝玩了很久，我们一起看了很多东西，还尝试了新的玩法。'.repeat(12);
  const fake = {
    'act-long': {
      id: 'act-long', title: longTitle, subtitle: '一段用于验证的设计说明'.repeat(6),
      category: '感官认知', coverImage: '', reviewStatus: 'approved'
    }
  };
  const s = makeScenario({
    activities: fake,
    record: REC({ activityId: 'act-long' }),
    observation: longObs
  });
  const m = s.page.data.model;
  assert.ok(m.activityTitle.length <= 33, '活动名须截断到 32 字 + 省略号');
  assert.equal(m.activityTitle.slice(-1), '…');
  assert.equal(m.observation, longObs, '观察原文不截断（由排版负责）');

  const canvas = s.built.canvasReal;
  const layout = canvas.computeLayout(m);
  assert.equal(layout.overflow, 0, '任何模块组合都不能溢出画布');
  assert.equal(layout.canvasWidth, 375);
  assert.equal(layout.canvasHeight, 750);
  assert.ok(layout.imageHeight >= 180 && layout.imageHeight <= 300);
  assert.ok(layout.lineLimits.observation >= 1);
  assert.ok(layout.lineLimits.note >= 1);

  const ctx = makeCtx();
  const wrapped = canvas.wrapLines(ctx, longObs, canvas.CONTENT_W - 24, 3);
  assert.ok(wrapped.lines.length <= 3);
  assert.equal(wrapped.truncated, true);
  assert.equal(wrapped.lines[wrapped.lines.length - 1].slice(-1), '…');

  const out = canvas.render(ctx, m, layout, { photo: null, cover: null, qr: null });
  assert.ok(out.drawnHeight <= canvas.CANVAS_H + 1, 'render 不得超出画布');
});

test('场景8 活动封面网络加载失败：图片返回 null，Canvas 与预览均回退', async () => {
  const wx = makeWx();
  const env = makeDataEnv(wx);
  const canvas = createLoader(wx, {})(P('utils/report-canvas.js'));

  // 无 createImage → 立即 resolve(null)
  const noImageNode = { width: 0, height: 0, getContext: () => makeCtx() };
  assert.equal(await canvas.loadImage(noImageNode, 'https://example.com/cover.png'), null);
  // onerror → null
  const errNode = {
    createImage() {
      const img = { width: 0, height: 0, set src(v) { if (this.onerror) this.onerror(); } };
      return img;
    }
  };
  assert.equal(await canvas.loadImage(errNode, 'https://example.com/cover.png'), null);
  assert.equal(canvas.drawCoverImage(makeCtx(), null, 0, 0, 100, 100), false);

  const m = env.reportData.buildReportModel(REC(), '');
  const layout = canvas.computeLayout(m);
  const ctx = makeCtx();
  assert.doesNotThrow(() => canvas.render(ctx, m, layout, { photo: null, cover: null, qr: null }));

  // 页面：无照片时 binderror → coverFailed=true；有照片时不覆盖用户选择
  const s = makeScenario({ record: REC(), observation: '' });
  s.page.onImageError();
  assert.equal(s.page.data.coverFailed, true);
  s.page._photoPath = '/tmp/p.jpg';
  s.page.setData({ photoPath: '/tmp/p.jpg', coverFailed: false });
  s.page.onImageError();
  assert.equal(s.page.data.coverFailed, false);
});

/* ================================================================== *
 * 9~10：相册授权失败 / 保存成功
 * ================================================================== */
test('场景9 用户拒绝相册授权：明确提示 + 引导重新授权，不误报成功', () => {
  const s = makeScenario({ record: REC(), observation: '' });
  s.wx._denyAlbum = true;
  s.page._saveToAlbum('/tmp/report_export.png');
  assert.equal(s.wx._calls.saveImageToPhotosAlbum, 1);
  assert.equal(s.wx._calls.modals.length, 1);
  assert.ok(s.wx._calls.modals[0].title.indexOf('需要相册权限') >= 0);
  assert.equal(s.wx._calls.modals[0].confirmText, '去设置');
  assert.equal(s.wx._calls.openSetting, 1, '确认后须调用 openSetting');
  assert.equal(s.page.data.saving, false);
  assert.ok(!s.wx._calls.toasts.includes('已保存到相册'), '不得误报保存成功');
  assert.ok(REPORT_JS.indexOf('auth deny|auth denied|authorize|permission') > 0);
});

test('场景10 用户保存小报成功：完整链路生成 → 导出 → 保存 → 成功反馈', async () => {
  const s = makeScenario({ record: REC(), observation: '今天按了发声键。' });
  s.page.handleSave();
  await tick(10);
  assert.equal(s.wx._calls.showLoading, 1);
  assert.equal(s.wx._calls.canvasToTempFilePath, 1, '须调用 canvasToTempFilePath');
  assert.equal(s.wx._calls.saveImageToPhotosAlbum, 1, '须调用 saveImageToPhotosAlbum');
  assert.ok(s.wx._calls.toasts.includes('已保存到相册'));
  assert.equal(s.wx._calls.hideLoading, 1);
  assert.equal(s.page.data.saving, false);
  assert.ok(REPORT_JS.indexOf("type: '2d'") < 0 || REPORT_WXML.indexOf('type="2d"') > 0);
  assert.ok(REPORT_WXML.indexOf('id="reportCanvas"') > 0);
});

/* ================================================================== *
 * 11：入口不误触
 * ================================================================== */
test('场景11 从足迹卡片进入小报不误触卡片原有事件', () => {
  assert.ok(CAL_WXML.indexOf('catchtap="openReport"') > 0, '入口须用 catchtap 阻断冒泡');
  assert.ok(CAL_WXML.indexOf('bindtap="openPolaroidModal"') > 0, '卡片原有事件须保留');
  assert.ok(CAL_WXML.indexOf('wx:if="{{item.totalCount > 0}}"') > 0, '无足迹不展示入口');
  assert.ok(CAL_WXML.indexOf('data-gi="{{gIdx}}"') > 0 && CAL_WXML.indexOf('data-ai="{{aIdx}}"') > 0);
  assert.ok(CAL_WXML.indexOf('做成小报') > 0);
  // 胶囊不与缩略图重叠：放在 entry-left-meta 内的「共 N 次」同行
  assert.ok(CAL_WXML.indexOf('entry-meta-row') > 0);
  assert.ok(CAL_WXSS.indexOf('padding: 27rpx 6rpx') > 0, '热区须扩到 88rpx');
  assert.ok(CAL_WXSS.indexOf('height: 34rpx') > 0);

  // 真正执行一次 openReport，验证只 navigateTo 到小报页
  const wx = makeWx();
  const stub = new Proxy({}, { get: () => () => '' });
  let calDef = null;
  const sandbox = {
    module: { exports: {} }, exports: {}, wx,
    Page: (d) => { calDef = d; },
    getApp: () => ({ globalData: {} }),
    require: () => stub, console, setTimeout, clearTimeout
  };
  vm.runInNewContext(CAL_JS, sandbox, { filename: 'calendar.js' });
  assert.ok(calDef && typeof calDef.openReport === 'function');
  const ctx = {
    data: { groupedRecords: [{ activities: [{ records: [{ id: 'fp_abc' }] }] }] }
  };
  calDef.openReport.call(ctx, { currentTarget: { dataset: { gi: '0', ai: '0' } } });
  assert.equal(wx._calls.navigateTo[0], '/pages/report/report?fid=fp_abc');
  assert.equal(wx._calls.modals.length, 0);
  assert.ok(CAL_JS.indexOf('openPolaroidModal') > 0, '不得改动原查看模式');
});

/* ================================================================== *
 * 12~13：账号隔离
 * ================================================================== */
function makeStoreEnv() {
  const wx = makeWx();
  let scope = 'guest';
  const scopeStub = {
    getScope: () => scope,
    GUEST_SCOPE: 'guest',
    USER_SCOPE_PREFIX: 'u:',
    toScope: (id) => (id ? 'u:' + id : 'guest')
  };
  const load = createLoader(wx, { [P('utils/account-scope.js')]: scopeStub });
  const reportStore = load(P('utils/report-store.js'));
  return { wx, reportStore, setScope: (s) => { scope = s; } };
}

test('场景12 不同账号的观察内容相互隔离', () => {
  const e = makeStoreEnv();
  e.setScope('u:1001');
  assert.equal(e.reportStore.saveObservation('fp_1', 'A 账号的观察'), true);
  e.setScope('u:2002');
  assert.equal(e.reportStore.getObservation('fp_1'), '', 'B 账号读不到 A 的内容');
  assert.equal(e.reportStore.saveObservation('fp_1', 'B 账号的观察'), true);
  e.setScope('u:1001');
  assert.equal(e.reportStore.getObservation('fp_1'), 'A 账号的观察', '切回 A 仍读 A 的内容');
  e.setScope('guest');
  assert.equal(e.reportStore.getObservation('fp_1'), '', '游客分区独立');
  assert.equal(e.reportStore.saveObservation('fp_1', '游客自己的观察'), true);

  assert.equal(e.reportStore.DRAFT_KEY, 'pm_report_draft_v1');
  assert.ok(e.wx._store['pm_report_draft_v1'], '只写独立草稿键');
  assert.equal(e.wx._store['companion_footprints'], undefined, '绝不写足迹键');
  const map = e.wx._store['pm_report_draft_v1'];
  assert.deepEqual(Object.keys(map).sort(), ['guest', 'u:1001', 'u:2002'].sort());
  assert.equal(map['guest']['fp_1'].observation, '游客自己的观察');
  assert.equal(map['u:1001']['fp_1'].observation, 'A 账号的观察');
  assert.equal(map['u:2002']['fp_1'].observation, 'B 账号的观察');
});

test('场景13 退出登录、切换账号后观察内容不串用（页面 onShow 重建）', () => {
  const e = makeStoreEnv();
  e.setScope('u:1001');
  e.reportStore.saveObservation('fp_1', '只在 A 可见的观察');

  const wx = e.wx;
  const env = makeDataEnv(wx);
  // 页面与真实 report-store 必须共用同一个 wx 存储桩，否则读不到已保存的草稿
  const built = loadPageDef(wx, env, {
    records: [REC({ id: 'fp_1' })],
    scope: 'u:1001',
    storeStub: e.reportStore
  });
  const page = instantiate(built, wx);
  page.onLoad({ fid: 'fp_1' });
  assert.equal(page.data.observation, '只在 A 可见的观察');
  page._photoPath = '/tmp/a_photo.jpg';
  page.setData({ photoPath: '/tmp/a_photo.jpg' });

  // 退出登录 → guest 分区
  e.setScope('guest');
  page.onShow();
  assert.equal(page.data.observation, '', '退出登录后不得沿用 A 的观察');
  assert.equal(page.data.photoPath, '', '退出登录后不得沿用 A 的照片');
  assert.equal(page._photoPath, '');
  assert.equal(page._scope, 'guest');

  // 切换到另一账号 B
  e.setScope('u:2002');
  page.onShow();
  assert.equal(page.data.observation, '');
  assert.equal(page._scope, 'u:2002');

  assert.ok(REPORT_JS.indexOf('if (this._scope !== scope)') > 0, 'onShow 须检测分区变化');
  assert.ok(REPORT_JS.indexOf("getObservation(fid)") > 0, '读取观察不得传 scopeKey');
});

/* ================================================================== *
 * 14：分享隐私
 * ================================================================== */
test('场景14 分享内容不含照片、观察、昵称和成长记录', () => {
  const s = makeScenario({
    record: REC(),
    observation: '这是绝对不能出现在分享里的观察原文SENTINEL_OBS'
  });
  s.wx._mediaPath = '/tmp/SENTINEL_PHOTO.png';
  s.page.handleChoosePhoto();
  const share = s.page.onShareAppMessage();
  const serialized = JSON.stringify(share);

  assert.equal(share.title, '一起陪宝宝玩一会儿');
  assert.equal(share.path, '/pages/index/index');
  assert.ok(share.imageUrl.indexOf('/assets/') === 0, '分享图必须是固定本地素材');
  assert.ok(!serialized.includes('SENTINEL_OBS'));
  assert.ok(!serialized.includes('SENTINEL_PHOTO'));
  assert.ok(!serialized.includes('小满'), '不得携带宝宝昵称');
  assert.ok(!serialized.includes('fp_1700000000001'), '不得携带足迹 ID');
  assert.ok(!serialized.includes('act-11'), '不得携带活动 ID');
  assert.ok(!serialized.includes('陪伴小记') && !serialized.includes('成长足迹'));

  assert.ok(REPORT_WXML.indexOf('open-type="share"') > 0, '沿用原生卡片分享');
  assert.ok(REPORT_WXML.indexOf('保存图片') > 0);
  assert.ok(REPORT_WXML.indexOf('分享小程序') > 0);
  // 两个独立动作，无「直接把小报图片发给其他用户」能力
  assert.ok(!/shareFileMessage|shareImageMessage|uploadFile|request\(/.test(REPORT_JS));
  // 不把点击当成分享成功：只检查是否存在真实埋点/成功回调，注释里的说明文字不算
  assert.ok(!/reportEvent\s*\(|reportAnalytics\s*\(|wx\.reportAnalytics|shareSuccess\s*\(|trackEvent\s*\(/.test(REPORT_JS));
  assert.ok(REPORT_JS.indexOf('微信不提供分享成功回调') > 0);
  assert.ok(fs.existsSync(P('assets/activities/paper_sound_detail.png')), '分享图素材须存在');
});

/* ================================================================== *
 * 15：原有功能不受影响 + 边界
 * ================================================================== */
test('场景15 原有足迹浏览、记录、删除功能不受影响', () => {
  const pages = JSON.parse(APP_JSON).pages;
  assert.deepEqual(pages.slice(0, 6), [
    'pages/index/index', 'pages/vault/vault', 'pages/calendar/calendar',
    'pages/profile/profile', 'pages/membership/membership', 'pages/agreement/agreement'
  ], '原有 6 个页面顺序不变');
  assert.equal(pages[6], 'pages/report/report');
  assert.equal(JSON.parse(APP_JSON).tabBar.custom, true, '自定义 tabBar 不变');

  assert.ok(CAL_WXML.indexOf('bindtap="openPolaroidModal"') > 0);
  assert.ok(CAL_JS.indexOf('closePolaroidModal()') > 0, '只读查看模式仍在');
  assert.ok(CAL_JS.indexOf('saveFootprint') >= 0 || CAL_JS.indexOf('polaroid') >= 0);
  assert.ok(POLAROID_WXML.indexOf("mode === 'view'") > 0, '拍立得只读语义未破坏');
  assert.ok(read('utils/storage.js').indexOf('saveFootprint') > 0, '足迹写入能力仍在');
  assert.ok(read('utils/storage.js').indexOf('getFootprintsForScope') > 0, '足迹浏览能力仍在');

  // activities.js 与 polaroid-modal 均未被本次改动
  const sha = crypto.createHash('sha256').update(read('data/activities.js')).digest('hex');
  assert.equal(sha, '2152dbea63ef180db14bad220ff57125dca2c2ade4d98a3994881422776e3cb1');
});

/* ================================================================== *
 * 附加断言：白名单真实性、不接 AI、无网络请求、存储与防抖
 * ================================================================== */
test('白名单与真实 activities.js 逐字比对：7 条纳入、act-05 排除、192 条未审不进入', () => {
  const wx = makeWx();
  const load = createLoader(wx, {});
  const alt = load(P('utils/report-altplay.js'));
  const ids = Object.keys(alt.WHITELIST);
  assert.equal(APPROVED.length, 8);
  assert.equal(ids.length, 7);
  assert.deepEqual(alt.APPROVED_IDS.slice().sort(), [
    'act-01', 'act-04', 'act-05', 'act-07', 'act-09', 'act-11', 'act-16', 'act-20'
  ]);

  const CJK = /[\u4e00-\u9fa5]/g;
  for (const id of ids) {
    const act = BY_ID[id];
    assert.ok(act, id + ' 必须存在于活动库');
    assert.equal(act.reviewStatus, 'approved', id + ' 必须是 approved');
    const item = alt.getAltPlay(id);
    assert.equal(item.sourceQuote, act.alternativePlay, id + ' sourceQuote 须与原文逐字一致');
    assert.ok(item.text.length > 0);
    assert.ok(!/act-\d+/.test(item.text), id + ' 不得含内部活动 ID');
    assert.ok(!/月龄/.test(item.text), id + ' 不得含月龄描述');
    assert.ok(!/待人工确认|合并建议|的区别|并入|保留本ID|不直接删除/.test(item.text));
    assert.ok(!/简单版|进阶版|替代材料/.test(item.text), id + ' 不得暴露内部版式标签');
    // 定稿不得引入原文之外的新汉字（只允许删减、选句、重组）
    const chars = (item.text.match(CJK) || []);
    for (const ch of chars) {
      assert.ok(item.sourceQuote.indexOf(ch) >= 0, id + ' 引入了原文没有的字: ' + ch);
    }
  }
  assert.equal(alt.getWhitelistedText('act-05'), '');
  assert.ok(alt.EXCLUDED['act-05'].indexOf('act-31') >= 0);
  // 192 条未审核活动一律不在白名单
  const pending = ALL_ACTIVITIES.filter((a) => a.reviewStatus !== 'approved');
  assert.equal(pending.length, 192);
  for (const a of pending) assert.equal(alt.getAltPlay(a.id), null);
  assert.equal(alt.getWhitelistedText('act-999'), '');
  assert.equal(alt.getWhitelistedText(''), '');
  // 保留安全限定语
  assert.ok(alt.getWhitelistedText('act-11').indexOf('无小零件') >= 0);
  assert.ok(alt.getWhitelistedText('act-16').indexOf('无小零件') >= 0);
  assert.ok(alt.getWhitelistedText('act-01').indexOf('不使用塑料袋') >= 0);
});

test('P1 本地模块不直连网络；P2 仅通过 report-ai 且客户端无密钥', () => {
  const files = [
    'utils/report-data.js', 'utils/report-store.js', 'utils/report-altplay.js',
    'utils/report-canvas.js', 'pages/report/report.js', 'pages/report/report.wxml'
  ];
  for (const f of files) {
    const src = read(f);
    assert.ok(!/wx\.request\s*\(|wx\.uploadFile|wx\.cloud|fetch\s*\(/.test(src), f + ' 不得发起网络请求');
    assert.ok(!/openai|anthropic|genai|dashscope|qwen|大模型|模型调用/.test(src), f + ' 不得接入 AI');
    assert.ok(!/require\(['"](?:openai|@google|anthropic)/.test(src));
  }
  const aiClient = read('utils/report-ai.js');
  assert.ok(!/api[_-]?key|secret|sk-[A-Za-z0-9]/i.test(aiClient), '客户端不得包含 AI 密钥');
  assert.ok(aiClient.indexOf("'/ai-report/generate'") > 0, 'P2 只走服务端 AI 接口');
  assert.ok(!/getFootprintsForScope[\s\S]{0,200}saveFootprint/.test(REPORT_JS), '不得写回足迹');
  assert.ok(REPORT_JS.indexOf('this._photoPath') > 0);
  assert.ok(!/setStorageSync[\s\S]{0,80}photo/i.test(REPORT_JS), '照片不得落 storage');
});

test('Canvas 设计尺寸、模块高度自适应与素材存在性', () => {
  const wx = makeWx();
  const c = createLoader(wx, {})(P('utils/report-canvas.js'));
  assert.equal(c.DESIGN_W, 750);
  assert.equal(c.DESIGN_H, 1500);
  assert.equal(c.CANVAS_W, 375);
  assert.equal(c.CANVAS_H, 750);

  const env = makeDataEnv(wx);
  const base = env.reportData.buildReportModel(REC(), '');
  const combos = [
    { observation: '', altPlayText: '' },
    { observation: '一句观察', altPlayText: '' },
    { observation: '', altPlayText: '一条玩法' },
    { observation: '一句观察', altPlayText: '一条玩法' },
    { observation: '长观察'.repeat(60), altPlayText: '长玩法'.repeat(60) }
  ];
  for (const combo of combos) {
    const m = Object.assign({}, base, combo);
    const layout = c.computeLayout(m);
    assert.equal(layout.overflow, 0, '组合不得溢出: ' + JSON.stringify(combo).slice(0, 40));
    assert.ok(layout.imageHeight >= 180);
    assert.ok(layout.lineLimits.note >= 1);
    const ctx = makeCtx();
    assert.doesNotThrow(() => c.render(ctx, m, layout, {}));
  }
  assert.ok(fs.existsSync(P('assets/images/gh_qrcode.png')), '品牌二维码素材须存在');
});

test('观察草稿：独立 key、防抖 400ms、上限 200 字、不写足迹', async () => {
  const s = makeScenario({ record: REC(), observation: '' });
  let saved = 0;
  s.built.storeStub.saveObservation = () => { saved += 1; return true; };
  assert.equal(s.built.storeStub.DRAFT_KEY, 'pm_report_draft_v1');
  assert.ok(REPORT_JS.indexOf('DRAFT_DEBOUNCE_MS = 400') > 0);
  assert.ok(REPORT_WXML.indexOf('maxlength="200"') > 0);

  s.page.onObservationInput({ detail: { value: '今天玩得很开心' } });
  assert.equal(s.page.data.observation, '今天玩得很开心');
  await tick(2);
  assert.equal(saved, 0, '防抖窗口内不得立即落盘');
  s.page.onHide();
  assert.equal(saved, 1, '离开页面须 flush 一次');
  assert.equal(s.wx._store['companion_footprints'], undefined);

  const tooLong = '字'.repeat(260);
  s.page.onObservationInput({ detail: { value: tooLong } });
  assert.equal(s.page.data.observation.length, 200, '输入须限制 200 字');
});

test('无可用足迹时不展示入口，页面仍可保存与分享（零输入）', () => {
  assert.ok(CAL_WXML.indexOf('wx:if="{{item.totalCount > 0}}"') > 0);
  const s = makeScenario({ record: REC(), observation: '' });
  assert.equal(s.page.data.blocked, false);
  assert.equal(s.page.data.photoPath, '');
  assert.equal(s.page.data.observation, '');
  assert.equal(typeof s.page.onShareAppMessage, 'function');
  assert.equal(typeof s.page.handleSave, 'function');
  // 基础生成不依赖登录
  assert.ok(!/ensureLogin\s*\(/.test(REPORT_JS), '本地基础生成不得强制登录');
});
