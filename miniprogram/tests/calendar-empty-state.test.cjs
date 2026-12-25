/**
 * 成长足迹空状态回归测试（不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/calendar-empty-state.test.cjs
 *
 * 覆盖：
 *   1) WXML 三分支结构：有记录 / 完全没有记录 / 某天没有记录
 *   2) 文案与入口按钮与需求一致
 *   3) 空存储时 allRecords 与 groupedRecords 均为空（触发首次空态分支）
 *   4) 有记录时 groupedRecords 正常分组（原展示逻辑不变）
 *   5) 「去今日推荐」用 switchTab 跳到真实存在的 tabBar 页面
 *   6) WXML 里绑定的事件方法在 calendar.js 中真实存在
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const WXML = fs.readFileSync(path.join(ROOT, 'pages/calendar/calendar.wxml'), 'utf8');
const WXSS = fs.readFileSync(path.join(ROOT, 'pages/calendar/calendar.wxss'), 'utf8');
const APP_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));

/** 加载 calendar.js：storage 用真实实现，network/auth 用桩，Page() 捕获页面定义 */
function loadCalendarPage(wxStub) {
  const cache = {};

  function loadFile(file) {
    if (cache[file]) return cache[file].exports;
    const module = { exports: {} };
    cache[file] = module;

    const dir = path.dirname(file);
    function req(p) {
      // records-api / auth 不参与本次断言，直接桩掉，避免任何网络与登录态依赖
      if (p.indexOf('records-api') >= 0) {
        return {
          fetchAllRecords: () => Promise.resolve({ ok: false, data: null, error: { type: 'auth' } }),
          uploadLocalFootprints: () => Promise.resolve({ ok: true, uploaded: 0 }),
        };
      }
      if (p.indexOf('auth') >= 0) {
        return {
          getToken: () => '',
          getUser: () => null,
          getSession: () => ({ loggedIn: false, userId: '', reason: 'no-token' }),
        };
      }
      let target = path.resolve(dir, p);
      if (!fs.existsSync(target)) target += '.js';
      return loadFile(target);
    }

    const sandbox = {
      module,
      exports: module.exports,
      require: req,
      console,
      wx: wxStub,
      Page: (def) => { sandbox.__page = def; },
      Component: (def) => { sandbox.__component = def; },
      App: () => {},
      getApp: () => ({ globalData: {} }),
      Promise,
      Date,
      Array,
      Object,
      String,
      Number,
      JSON,
      RegExp,
      Error,
    };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    if (sandbox.__page) module.exports = sandbox.__page;
    return module.exports;
  }

  return loadFile(path.join(ROOT, 'pages/calendar/calendar.js'));
}

function createWx(initial) {
  const store = new Map(Object.entries(initial || {}));
  return {
    __store: store,
    __switches: [],
    getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
    setStorageSync: (k, v) => { store.set(k, v); },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    switchTab(opt) { this.__switches.push(opt); },
    getTabBar: () => ({ setData() {} }),
    showToast() {},
    showModal() {},
  };
}

/** 构造一个可用的页面实例：绑定 data 与 setData */
function makePage(pageDef, wx) {
  const page = Object.assign({}, pageDef);
  page.data = JSON.parse(JSON.stringify(pageDef.data));
  page.setData = function (patch, cb) {
    Object.keys(patch).forEach((k) => { page.data[k] = patch[k]; });
    if (typeof cb === 'function') cb();
  };
  page.getTabBar = () => ({ setData() {} });
  return page;
}

/* ----------------- 1. WXML 三分支结构 ----------------- */

test('WXML：有记录 / 完全为空 / 某天为空 三个分支都存在', () => {
  assert.ok(WXML.includes('wx:if="{{groupedRecords.length > 0}}"'), '缺少有记录分支');
  assert.ok(WXML.includes('wx:elif="{{allRecords.length === 0}}"'), '缺少「完全没有记录」分支');
  assert.ok(WXML.includes('wx:else'), '缺少「某天没有记录」兜底分支');
});

test('WXML：首次空态文案与入口与需求一致', () => {
  assert.ok(WXML.includes('第一次陪玩记录，还没开始哦'), '主文案不符');
  assert.ok(
    WXML.includes('每一次陪伴都值得记录，完成一次活动后，这里就会留下你们的小足迹。'),
    '辅助文案不符'
  );
  assert.ok(WXML.includes('去今日推荐'), '缺少操作入口文案');
});

test('WXML：原有「某天为空」文案保留，未被改写', () => {
  assert.ok(WXML.includes('这一天还没有留下陪伴印记'), '原空态文案被误改');
  assert.ok(WXML.includes('去活动库挑选一个喜欢的玩法，记录宝贝的成长吧'), '原辅助文案被误改');
});

test('WXSS：新增入口按钮样式存在，且未删除原有空态样式', () => {
  assert.ok(WXSS.includes('.empty-action-btn'), '缺少按钮样式');
  assert.ok(WXSS.includes('.empty-state-card'), '原有空态卡片样式丢失');
  assert.ok(WXSS.includes('.empty-title'), '原有标题样式丢失');
  assert.ok(WXSS.includes('.empty-desc'), '原有描述样式丢失');
});

/* ----------------- 2. 空存储 → 触发首次空态 ----------------- */

test('空存储：allRecords 与 groupedRecords 均为空', () => {
  const wx = createWx();
  const page = makePage(loadCalendarPage(wx), wx);
  page.refreshCalendarAndRecords();

  assert.strictEqual(page.data.allRecords.length, 0, 'allRecords 应为空');
  assert.strictEqual(page.data.groupedRecords.length, 0, 'groupedRecords 应为空');
  // WXML 的首次空态条件就是 allRecords.length === 0
  assert.strictEqual(page.data.allRecords.length === 0, true, '应命中首次空态分支');
});

test('空存储：周视图仍然正常生成 7 天（不因空态退化）', () => {
  const wx = createWx();
  const page = makePage(loadCalendarPage(wx), wx);
  page.refreshCalendarAndRecords();

  assert.strictEqual(page.data.weekDays.length, 7, '周条应为 7 天');
  page.data.weekDays.forEach((d) => {
    assert.strictEqual(d.hasCheckedIn, false, '无记录时不应有打卡点');
  });
});

/* ----------------- 3. 有记录 → 原展示逻辑不变 ----------------- */

test('有记录：groupedRecords 正常分组，不进入空态', () => {
  const wx = createWx({
    companion_footprints: [
      { id: 'fp-a', date: '2026-11-16', activityTitle: '彩色纸条沙沙响', durationMinutes: 5, totalCount: 1, timestamp: 300 },
      { id: 'fp-b', date: '2026-11-15', activityTitle: '翻身小飞机', durationMinutes: 3, totalCount: 2, timestamp: 200 },
    ],
  });
  const page = makePage(loadCalendarPage(wx), wx);
  page.refreshCalendarAndRecords();

  assert.strictEqual(page.data.allRecords.length, 2);
  assert.strictEqual(page.data.groupedRecords.length, 2, '两天应分成两组');
  assert.strictEqual(page.data.allRecords.length === 0, false, '不得命中首次空态');
  assert.ok(page.data.groupedRecords[0].activities[0].cleanTitle, '分组标题应正常');
});

test('选定某一天且该天无记录：进入「某天为空」分支而非首次空态', () => {
  const wx = createWx({
    companion_footprints: [
      { id: 'fp-a', date: '2026-11-16', activityTitle: '测试活动', durationMinutes: 5, totalCount: 1, timestamp: 1 },
    ],
  });
  const page = makePage(loadCalendarPage(wx), wx);
  page.data.selectedDate = '2026-01-01';
  page.refreshCalendarAndRecords();

  assert.strictEqual(page.data.groupedRecords.length, 0, '该天无记录');
  assert.strictEqual(page.data.allRecords.length === 0, false, '全局仍有记录，不应进入首次空态');
});

/* ----------------- 4. 入口跳转 ----------------- */

test('入口跳转：使用 switchTab 跳到真实存在的 tabBar 页面', () => {
  const wx = createWx();
  const page = makePage(loadCalendarPage(wx), wx);
  assert.strictEqual(typeof page.goToTodayRecommend, 'function', '方法未定义');

  page.goToTodayRecommend();
  assert.strictEqual(wx.__switches.length, 1, '应发起一次跳转');
  const opt = wx.__switches[0];
  assert.strictEqual(opt.url, '/pages/index/index', '跳转地址应为今日推荐页');

  // 真实存在性校验：页面必须在 app.json 的 pages 中
  assert.ok(APP_JSON.pages.includes('pages/index/index'), 'pages/index/index 不是真实页面');
  // tabBar 页面必须用 switchTab，navigateTo 会失败
  const tabPaths = APP_JSON.tabBar.list.map((i) => i.pagePath);
  assert.ok(tabPaths.includes('pages/index/index'), '应为 tabBar 页面，必须用 switchTab');
});

/* ----------------- 5. 事件绑定完整性 ----------------- */

test('WXML 绑定的所有 bindtap 方法都在 calendar.js 中存在', () => {
  const wx = createWx();
  const page = makePage(loadCalendarPage(wx), wx);

  const bindings = [];
  const re = /bind(?:tap|:tap)="([^"]+)"/g;
  let m;
  while ((m = re.exec(WXML)) !== null) bindings.push(m[1]);

  assert.ok(bindings.length > 0, '未解析到任何事件绑定');
  bindings.forEach((name) => {
    assert.strictEqual(typeof page[name], 'function', '事件方法缺失: ' + name);
  });
  assert.ok(bindings.includes('goToTodayRecommend'), '空态入口未绑定事件');
});
