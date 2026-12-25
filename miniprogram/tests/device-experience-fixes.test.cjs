/**
 * 真机体验修复的专项回归测试（不依赖微信开发者工具）
 *
 * 覆盖本次任务的三组问题：
 *   P0-活动图片：本地兜底列表 / 成长足迹分组 / 查看模式都必须拿到真实封面
 *   P0-拍立得：只读查看模式不产生写入、多图列表、落库提示三态不互相打脸
 *   P1-布局：分类标签不允许被压成竖排（WXSS 规则 + 遮罩结构回归）
 *
 * 运行：node --test "miniprogram/tests/*.test.cjs"
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const ASSET_BASE = 'https://api.wanmate.cn';

/* ------------------------------ 加载器 ------------------------------ */

function createLoader(wxStub, overrides) {
  const cache = {};
  const stubMap = overrides || {};

  function load(file) {
    if (stubMap[file]) return stubMap[file];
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
  const calls = { toasts: [], loading: 0, hideLoading: 0 };
  const wx = Object.assign({
    getStorageSync: (k) => store[k],
    setStorageSync: (k, v) => { store[k] = v; },
    removeStorageSync: (k) => { delete store[k]; },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    request: () => {},
    showToast: (opt) => { calls.toasts.push(opt); },
    showModal: () => {},
    showLoading: () => { calls.loading += 1; },
    hideLoading: () => { calls.hideLoading += 1; },
    __store: store,
    __calls: calls,
  }, overrides || {});
  return wx;
}

const SEVEN = {
  'act-07': 'drum_rhythm_detail.png',
  'act-09': 'vocal_imitation_detail.png',
  'act-11': 'animal_sounds_detail.png',
  'act-12': 'handkerchief_pull_detail.png',
  'act-13': 'foot_discovery_detail.png',
  'act-16': 'soft_block_mover_detail.png',
  'act-18': 'hand_clapping_detail.png',
};

/* ------------------------- P0：7 个活动的图片 ------------------------- */

test('本地兜底列表（接口不可用时）7 个活动也必须有封面', () => {
  const load = createLoader(baseWx());
  const api = load(path.join(ROOT, 'utils/activity-api.js'));
  const list = api.getLocalApprovedActivities();

  assert.ok(list.length > 0, '本地应有已审核活动');
  Object.keys(SEVEN).forEach((id) => {
    const act = list.find((a) => a.id === id);
    assert.ok(act, id + ' 不在本地已审核列表里');
    assert.strictEqual(
      act.coverImage,
      ASSET_BASE + '/assets/activities/' + SEVEN[id],
      id + ' 本地兜底时封面为空 → 真机就是「活动没有图片」'
    );
  });
});

test('本地兜底列表不得把整包图打进小程序（必须是 https 外链）', () => {
  const load = createLoader(baseWx());
  const api = load(path.join(ROOT, 'utils/activity-api.js'));
  api.getLocalApprovedActivities().forEach((act) => {
    if (!act.coverImage) return;
    assert.ok(
      act.coverImage.indexOf('https://') === 0,
      act.id + ' 封面不是远程 URL：' + act.coverImage
    );
  });
});

test('封面解析带记忆化：同一活动多次解析得到同一个字符串（避免重复下载）', () => {
  const load = createLoader(baseWx());
  const cover = load(path.join(ROOT, 'utils/activity-cover.js'));
  const a = cover.resolveCoverUrl({ id: 'act-12', title: '彩色手绢抽抽乐' });
  const b = cover.resolveCoverUrl({ id: 'act-12', title: '彩色手绢抽抽乐' });
  assert.strictEqual(a, b);
  assert.strictEqual(a, ASSET_BASE + '/assets/activities/handkerchief_pull_detail.png');
});

test('成长足迹分组：没有存封面的老记录按活动补图，已有实拍图不被覆盖', () => {
  const wx = baseWx();
  wx.__store.companion_footprints = [
    { id: 'f1', date: '2026-11-16', activityId: 'act-12', activityTitle: '彩色手绢抽抽乐', durationMinutes: 5 },
    { id: 'f2', date: '2026-11-16', activityId: 'act-12', activityTitle: '彩色手绢抽抽乐', durationMinutes: 6, coverImage: 'wxfile://tmp_user_photo.jpg' },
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

  const group = ctx.data.groupedRecords[0].activities[0];
  assert.strictEqual(
    group.coverImage,
    ASSET_BASE + '/assets/activities/handkerchief_pull_detail.png',
    '分组封面必须补齐'
  );
  assert.strictEqual(group.records.length, 2);
  assert.strictEqual(
    group.records[0].coverImage,
    ASSET_BASE + '/assets/activities/handkerchief_pull_detail.png',
    '无图记录要补图（查看模式轮播才不会一片灰）'
  );
  assert.strictEqual(
    group.records[1].coverImage,
    'wxfile://tmp_user_photo.jpg',
    '用户实拍图不能被活动封面覆盖'
  );
});

/* ------------------------- P0：拍立得查看模式 ------------------------- */

test('拍立得查看模式：只读、不换图、多图列表补齐封面', () => {
  const wx = baseWx();
  let chooseCalled = 0;
  wx.chooseMedia = () => { chooseCalled += 1; };

  const load = createLoader(wx);
  const def = load(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'));

  const records = [
    { id: 'a', activityId: 'act-07', activityTitle: '拍拍鼓与节奏律动', date: '2026-11-15' },
    { id: 'b', activityId: 'act-07', activityTitle: '拍拍鼓与节奏律动', date: '2026-11-15', coverImage: 'wxfile://tmp_b.jpg' },
  ];

  const ctx = {
    data: {
      mode: 'view',
      records,
      initialIndex: 1,
      currentIndex: 0,
      viewList: [],
      selectedMood: { emoji: '😍', text: '开心' },
    },
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent() {},
  };
  Object.keys(def.methods).forEach((k) => { ctx[k] = def.methods[k].bind(ctx); });

  def.observers['visible, records, initialIndex, mode'].call(ctx, true);

  assert.strictEqual(ctx.data.currentIndex, 1, '按 initialIndex 定位');
  assert.strictEqual(ctx.data.viewList.length, 2, '多图必须全部进入轮播列表');
  assert.strictEqual(
    ctx.data.viewList[0].coverImage,
    ASSET_BASE + '/assets/activities/drum_rhythm_detail.png',
    '无图记录要补图'
  );
  assert.strictEqual(ctx.data.viewList[1].coverImage, 'wxfile://tmp_b.jpg');

  // 只读：点图片不得唤起相册
  def.methods.handleChoosePhoto.call(ctx);
  assert.strictEqual(chooseCalled, 0, '查看模式不允许换图');
});

/* ------------------------- P0：落库提示三态 ------------------------- */

function loadCommit(env) {
  const storageStub = { saveFootprint: env.saveFootprint };
  const recordsStub = { createRecord: env.createRecord };
  const authStub = {
    getToken: env.getToken,
    // 与 utils/auth.getSession 语义一致：无 token 即游客，有 token 视为已登录
    getSession: () => {
      const token = env.getToken ? env.getToken() : '';
      return token
        ? { loggedIn: true, userId: 'test-user', reason: '' }
        : { loggedIn: false, userId: '', reason: 'no-token' };
    },
  };

  const load = createLoader(env.wx, {
    [path.join(ROOT, 'utils/storage.js')]: storageStub,
    [path.join(ROOT, 'utils/records-api.js')]: recordsStub,
    [path.join(ROOT, 'utils/auth.js')]: authStub,
  });
  return load(path.join(ROOT, 'utils/footprint-commit.js'));
}

const RECORD = { id: 'footprint_x', date: '2026-11-16', activityTitle: '拍拍鼓与节奏律动' };

test('落库提示：本地写失败时不谎报成功', async () => {
  const wx = baseWx();
  const commit = loadCommit({
    wx,
    saveFootprint: () => false,
    createRecord: () => Promise.resolve({ ok: true }),
    getToken: () => 'token',
  });
  const res = await commit.commitFootprint(RECORD);
  assert.strictEqual(res.local, 'fail');
  assert.strictEqual(res.cloud, 'none');
  assert.strictEqual(wx.__calls.toasts.length, 1);
  assert.strictEqual(wx.__calls.toasts[0].title, '保存失败，请重试');
});

test('落库提示：游客只报「保存成功！」，不制造失败提示', async () => {
  const wx = baseWx();
  let created = 0;
  const commit = loadCommit({
    wx,
    saveFootprint: () => true,
    createRecord: () => { created += 1; return Promise.resolve({ ok: true }); },
    getToken: () => '',
  });
  const res = await commit.commitFootprint(RECORD);
  assert.strictEqual(res.local, 'ok');
  assert.strictEqual(res.cloud, 'skipped');
  assert.strictEqual(created, 0, '游客不发注定 401 的请求');
  assert.strictEqual(wx.__calls.toasts[0].title, '保存成功！');
});

test('落库提示：本地 + 服务端都成功时报「保存成功！」', async () => {
  const wx = baseWx();
  const commit = loadCommit({
    wx,
    saveFootprint: () => true,
    createRecord: () => Promise.resolve({ ok: true }),
    getToken: () => 'token',
  });
  const res = await commit.commitFootprint(RECORD);
  assert.strictEqual(res.local, 'ok');
  assert.strictEqual(res.cloud, 'synced');
  assert.strictEqual(wx.__calls.loading, 1, '同步期间应有一次 loading 占位');
  assert.strictEqual(wx.__calls.hideLoading, 1);
  assert.strictEqual(wx.__calls.toasts[0].title, '保存成功！');
});

test('落库提示：服务端失败时报「保存失败，请重试」，不谎报成功', async () => {
  const wx = baseWx();
  const commit = loadCommit({
    wx,
    saveFootprint: () => true,
    createRecord: () => Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'http', statusCode: 500, message: 'HTTP 500' },
    }),
    getToken: () => 'token',
  });
  const res = await commit.commitFootprint(RECORD);
  assert.strictEqual(res.local, 'ok');
  assert.strictEqual(res.cloud, 'failed');

  // 本地写成功但服务端失败 = 整条记录没存完整，只能报失败，供上层「不自动关闭 + 可重试」
  const titles = wx.__calls.toasts.map((t) => t.title);
  assert.deepStrictEqual(titles, ['保存失败，请重试']);
  assert.ok(
    titles.every((t) => t.indexOf('保存成功') < 0),
    '不得出现与服务端失败互相矛盾的「保存成功」'
  );
});

test('落库提示：登录服务不可用时按游客处理，不弹失败', async () => {
  const wx = baseWx();
  const commit = loadCommit({
    wx,
    saveFootprint: () => true,
    createRecord: () => Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'auth-unavailable', message: '登录服务暂不可用' },
    }),
    getToken: () => 'token',
  });
  const res = await commit.commitFootprint(RECORD);
  assert.strictEqual(res.local, 'ok');
  assert.strictEqual(res.cloud, 'skipped');
  assert.strictEqual(wx.__calls.toasts[0].title, '保存成功！');
});

/* ------------------------- P1：布局回归 ------------------------- */

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('布局：「大运动」等分类标签不允许被压成竖排', () => {
  const vault = readFile('pages/vault/vault.wxss');
  const badge = vault.match(/\.card-badge\s*{[^}]*}/);
  assert.ok(badge, '找不到 .card-badge');
  assert.ok(badge[0].includes('white-space: nowrap'), '分类标签必须 nowrap');
  assert.ok(badge[0].includes('flex-shrink: 0'), '分类标签不允许被压缩');

  const title = vault.match(/\.card-title\s*{[^}]*}/);
  assert.ok(title[0].includes('min-width: 0'), '标题要能省略而不是挤压标签');
  assert.ok(title[0].includes('text-overflow: ellipsis'));

  const tag = vault.match(/\.filter-tag\s*{[^}]*}/);
  assert.ok(tag[0].includes('white-space: nowrap'), '筛选标签必须 nowrap');
  assert.ok(tag[0].includes('flex: 0 0 auto') || tag[0].includes('flex-shrink: 0'));

  const modalCss = readFile('components/activity-modal/activity-modal.wxss');
  const pill = modalCss.match(/\.category-pill\s*{[^}]*}/);
  assert.ok(pill[0].includes('white-space: nowrap'), '详情页分类标签必须 nowrap');
  assert.ok(pill[0].includes('flex-shrink: 0'));

  const indexCss = readFile('pages/index/index.wxss');
  const tagPill = indexCss.match(/\.tag-pill\s*{[^}]*}/);
  assert.ok(tagPill[0].includes('white-space: nowrap'), '首页标签不得在字内换行');
});

test('布局：活动宝库筛选胶囊不被裁切，首尾不被内容区硬切', () => {
  const vault = readFile('pages/vault/vault.wxss');

  const row = vault.match(/\.tag-row\s*{[^}]*}/);
  assert.ok(row, '找不到 .tag-row');
  assert.ok(!/height:\s*\d/.test(row[0]), '横向滚动行不得固定高度（会裁切胶囊顶部，出现上平下圆）');
  assert.ok(row[0].includes('padding: 4rpx 32rpx'), '行内需留出上下呼吸 + 左右 32rpx 内边距');

  const section = vault.match(/\.filter-section\s*{[^}]*}/);
  assert.ok(/-32rpx/.test(section[0]), '筛选区需左右出血到屏幕边缘，避免尾端胶囊贴内容边界被切半');

  const tag = vault.match(/\.filter-tag\s*{[^}]*}/);
  assert.ok(tag[0].includes('height: 56rpx'), '胶囊高度 56rpx');
  assert.ok(tag[0].includes('border-radius: 28rpx'), '圆角半径应等于高度一半，保证是标准胶囊');
  assert.ok(vault.match(/\.filter-tag-cat\.active\s*{[^}]*}/), '分类行选中态需有独立样式（深浅两级绿）');

  const wxml = readFile('pages/vault/vault.wxml');
  assert.ok(wxml.includes('filter-tag filter-tag-cat'), '分类行胶囊需带 filter-tag-cat 类');
  assert.ok(
    /scroll-x class="tag-scroll"[\s\S]*?<view class="tag-row">/.test(wxml),
    '筛选行必须是 scroll-view 包内层 .tag-row（滚动容器不承担布局，避免固定高度裁切）'
  );
  assert.ok(vault.match(/\.tag-scroll \+ \.tag-scroll\s*{[^}]*}/), '两行之间需有独立间距规则');
});

test('拍立得：遮罩与卡片分层，catchtouchmove 不能拦到 swiper', () => {
  const wxml = readFile('components/polaroid-modal/polaroid-modal.wxml');
  const maskTag = wxml.match(/<view[\s\S]*?class="polaroid-mask"[\s\S]*?>/);
  assert.ok(maskTag, '缺少独立遮罩层');
  assert.ok(maskTag[0].includes('catchtouchmove'), '遮罩需要 catchtouchmove 阻止穿透滚动');
  assert.ok(maskTag[0].includes('id="polaroidOverlay"'), '遮罩需要 id 供点击判定');

  // 最外层容器不能再挂 catchtouchmove（否则 swiper 划不动）
  const rootTag = wxml.match(/<view wx:if="\{\{visible\}\}" class="polaroid-overlay">/);
  assert.ok(rootTag, '外层容器不应再挂 catchtouchmove');

  assert.ok(wxml.includes('class="polaroid-photo-box"') && wxml.includes('<swiper'), '多图轮播必须保留');
});

test('拍立得：查看模式不出现「只读」字样，且不渲染换图入口', () => {
  const wxml = readFile('components/polaroid-modal/polaroid-modal.wxml');
  const viewBlock = wxml.split("mode === 'view'")[1] || '';
  const viewOnly = viewBlock.split('wx:else')[0];
  const createBlock = viewBlock.split('wx:else')[1] || '';
  // 「只读」是 mode="view" 的内部状态术语，妈妈们只是回顾照片，不该看到权限感文案
  assert.ok(!viewOnly.includes('只读'), '查看模式不得出现「只读」字样');
  assert.ok(!viewOnly.includes('readonly-chip'), '只读标签与其样式类应彻底移除');
  assert.ok(!viewOnly.includes('handleChoosePhoto'), '查看模式不得绑定换图');
  assert.ok(createBlock.includes('handleChoosePhoto'), '新建模式需要保留换图入口');
});

test('首页图片体验：有骨架占位、失败兜底与去重加载回调', () => {
  const wxml = readFile('pages/index/index.wxml');
  assert.ok(wxml.includes('cover-skeleton'), '缺少封面骨架占位');
  assert.ok(wxml.includes('cover-fallback'), '缺少加载失败兜底');
  assert.ok(wxml.includes('bindload="handleCoverLoad"'), '缺少加载完成回调');
  assert.ok(wxml.includes('binderror="handleCoverError"'), '缺少加载失败回调');
  assert.ok(wxml.includes("lazy-load=\"{{true}}\""), '小卡片必须懒加载');

  const css = readFile('pages/index/index.wxss');
  assert.ok(css.includes('@keyframes pm-shimmer'), '缺少骨架微光动画');
});
