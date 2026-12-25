/**
 * 活动分享「邀请好友一起玩同款活动」专项测试（2026-11-20）
 *
 * 复用现有邀请码与登录绑定链路，不新建奖励系统。覆盖：
 *   1) 分享路径同时携带活动 ID + 邀请码，格式正确
 *   2) 分享文案含活动名称、封面作为 imageUrl；游客无码也能分享
 *   3) 解析落地参数（冷启动 onLoad / 热启动 getEnterOptionsSync 同构）
 *   4) 好友落地：暂存邀请码 + 记住活动 ID；已登录主动尝试绑定；未登录仅暂存
 *   5) 两条入口（详情页 / 拍立得组件）均有 open-type=share 按钮，且不写记录
 *   6) 不同活动分享落地到不同详情（activityId 不混）
 *   7) 现有邀请码暂存/绑定接口未被替换（仍复用 invite-store / invite-flow / invite-api）
 *
 * 运行：node --test miniprogram/tests/activity-invite-share.test.cjs
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLoader } = require('./helpers/mini-loader.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const INDEX_JS = read('pages/index/index.js');
const VAULT_JS = read('pages/vault/vault.js');
const MODAL_JS = read('components/activity-modal/activity-modal.js');
const MODAL_WXML = read('components/activity-modal/activity-modal.wxml');
const POLAROID_JS = read('components/polaroid-modal/polaroid-modal.js');
const POLAROID_WXML = read('components/polaroid-modal/polaroid-modal.wxml');
const APP_JSON = JSON.parse(read('app.json'));
const INDEX_JSON = JSON.parse(read('pages/index/index.json'));
const VAULT_JSON = JSON.parse(read('pages/vault/vault.json'));

const loadUtil = createLoader({});
const activityShare = loadUtil(path.join(ROOT, 'utils/activity-share.js'));

/* ---------- 1. 分享路径与内容（纯函数） ---------- */

test('分享路径同时携带活动 ID 与邀请码，参数顺序固定', () => {
  const p = activityShare.buildActivitySharePath('act-11', 'ABC123', '/pages/index/index');
  assert.equal(p, '/pages/index/index?activityId=act-11&inviteCode=ABC123');
});

test('游客/无邀请码分享：路径仅带 activityId，不带 inviteCode', () => {
  const p = activityShare.buildActivitySharePath('act-22', '', '/pages/vault/vault');
  assert.equal(p, '/pages/vault/vault?activityId=act-22');
  assert.ok(!p.includes('inviteCode'), '无码不伪造邀请码');
});

test('无活动无邀请码：路径为纯落地页，仍可分享', () => {
  assert.equal(activityShare.buildActivitySharePath('', '', '/pages/index/index'), '/pages/index/index');
});

test('参数做 URL 编码，避免特殊字符破坏路径', () => {
  const p = activityShare.buildActivitySharePath('a b', 'C+1', '/pages/index/index');
  assert.ok(p.includes('activityId=a%20b'));
  assert.ok(p.includes('inviteCode=C%2B1'));
});

test('分享文案含活动名称与奖励信息，封面作为 imageUrl', () => {
  const c = activityShare.buildActivityShareContent(
    { id: 'act-11', title: '袋鼠爬爬', coverImage: 'https://cdn/cover.png' },
    'ABC123',
    '/pages/index/index'
  );
  assert.ok(c.title.includes('袋鼠爬爬'), '标题含活动名');
  assert.ok(c.title.includes('3 天'), '标题含奖励');
  assert.equal(c.path, '/pages/index/index?activityId=act-11&inviteCode=ABC123');
  assert.equal(c.imageUrl, 'https://cdn/cover.png', '封面作为分享图');
});

test('无活动名时文案不含空书名号，且不伪造封面', () => {
  const c = activityShare.buildActivityShareContent({}, '', '/pages/index/index');
  assert.ok(!c.title.includes('「」'));
  assert.equal(c.imageUrl, undefined);
});

test('拍立得记录结构（activityTitle/activityId）也能生成正确分享', () => {
  const c = activityShare.buildActivityShareContent(
    { id: 'act-9', activityTitle: '感官袋', coverImage: 'x' },
    'CODE9',
    '/pages/vault/vault'
  );
  assert.ok(c.title.includes('感官袋'));
  assert.ok(c.path.includes('activityId=act-9'));
});

/* ---------- 2. 解析落地参数 ---------- */

test('解析分享落地参数（onLoad options / enterOptions.query 同构）', () => {
  assert.deepEqual(
    activityShare.parseShareQuery({ activityId: 'act-11', inviteCode: 'ABC123', extra: 1 }),
    { activityId: 'act-11', inviteCode: 'ABC123' }
  );
  assert.deepEqual(activityShare.parseShareQuery({}), { activityId: '', inviteCode: '' });
});

/* ---------- 3. 页面落地行为 ---------- */

function createPageEnv(pageJs, opts) {
  const options = opts || {};
  const storage = new Map();
  if (options.loggedIn !== false) {
    storage.set('pm_token', 'tok');
    storage.set('pm_user', { id: 'u-friend' });
  }
  const calls = { staged: [], binds: [], loadedDetails: [] };
  const wx = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    getEnterOptionsSync: () => ({ query: options.enterQuery || {} }),
    getLaunchOptionsSync: () => ({ query: options.enterQuery || {} }),
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getSystemInfoSync: () => ({ pixelRatio: 1 }),
    switchTab: () => {}, navigateTo: () => {}, showToast: () => {}, showModal: () => {},
    showLoading: () => {}, hideLoading: () => {},
  };
  const loadUtilLocal = createLoader(wx);
  const inviteApi = {
    fetchInviteInfo: () => Promise.resolve({ ok: true, data: { inviteCode: 'MYCODE1' } }),
  };
  let def = null;
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('activity-share') >= 0) return activityShare;
      if (String(p).indexOf('invite-store') >= 0) {
        return { stageCode: (code) => { calls.staged.push(code); return !!code; } };
      }
      if (String(p).indexOf('invite-api') >= 0) return inviteApi;
      if (String(p).indexOf('invite-flow') >= 0) {
        return { tryAutoBind: () => { calls.binds.push(true); return Promise.resolve(true); } };
      }
      if (String(p).indexOf('profile-store') >= 0) return loadUtilLocal(path.join(ROOT, 'utils/profile-store.js'));
      if (String(p).indexOf('account-scope') >= 0) return loadUtilLocal(path.join(ROOT, 'utils/account-scope.js'));
      if (String(p).indexOf('auth') >= 0) return loadUtilLocal(path.join(ROOT, 'utils/auth.js'));
      if (String(p).indexOf('activity-api') >= 0) {
        return {
          getLocalApprovedActivities: () => [], getCachedActivities: () => null,
          fetchApprovedActivities: () => Promise.resolve({ ok: false }),
          filterHomeRecommended: (list) => list || [],
        };
      }
      if (String(p).indexOf('pay-api') >= 0) return { fetchMembershipStatus: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('baby-api') >= 0) return { fetchBaby: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('vip-modal-page') >= 0) {
        return { open: () => {}, close: () => {}, showTabBar: () => {}, hideTabBar: () => {}, forceCloseOnPageHide: () => {} };
      }
      if (String(p).indexOf('theme-api') >= 0) return { fetchThemes: () => Promise.resolve({ ok: false }), fetchThemeDetail: () => Promise.resolve({ ok: false }) };
      if (String(p).indexOf('activity-cover') >= 0) return { resolveCoverUrl: () => '' };
      if (String(p).indexOf('footprint-commit') >= 0) return { commitFootprint: () => {} };
      if (String(p).indexOf('themes') >= 0) return { THEMES: [], THEME_RELATIONS: [] };
      return { resolveCoverUrl: () => '' };
    },
    Page: (d) => { def = d; },
    wx, console, setTimeout, clearTimeout, Promise,
  };
  vm.runInNewContext(pageJs, sandbox, { filename: 'page.js' });
  const page = {};
  Object.keys(def).forEach((k) => { page[k] = def[k]; });
  page.data = JSON.parse(JSON.stringify(def.data));
  page.setData = function (patch) { Object.assign(this.data, patch); };
  page.loadActivityDetail = function (id) { calls.loadedDetails.push(id); };
  return { page, calls };
}

test('首页：好友带码落地 → 暂存邀请码并打开对应活动详情', () => {
  const { page, calls } = createPageEnv(INDEX_JS, { loggedIn: false });
  page.onLoad({ activityId: 'act-11', inviteCode: 'FRIEND1' });
  assert.deepEqual(calls.staged, ['FRIEND1'], '邀请码被暂存（未登录也暂存）');
  assert.equal(calls.binds.length, 0, '未登录不发起绑定');
  page.consumePendingShareActivity();
  assert.deepEqual(calls.loadedDetails, ['act-11'], '打开分享的活动详情');
});

test('宝库：好友带码落地 → 同样暂存并打开对应活动', () => {
  const { page, calls } = createPageEnv(VAULT_JS, { loggedIn: false });
  page.onLoad({ activityId: 'act-33', inviteCode: 'FRIEND2' });
  assert.deepEqual(calls.staged, ['FRIEND2']);
  page.consumePendingShareActivity();
  assert.deepEqual(calls.loadedDetails, ['act-33']);
});

test('已登录好友打开分享链接：暂存码 + 主动尝试一次绑定', () => {
  const { page, calls } = createPageEnv(INDEX_JS, { loggedIn: true });
  page.onLoad({ activityId: 'act-11', inviteCode: 'FRIEND3' });
  assert.deepEqual(calls.staged, ['FRIEND3']);
  assert.equal(calls.binds.length, 1, '已登录主动绑定一次（复用 invite-flow 防重与幂等）');
});

test('热启动：TabBar 页从 enterOptions 补取参数（不重入 onLoad）', () => {
  const { page, calls } = createPageEnv(INDEX_JS, {
    loggedIn: false,
    enterQuery: { activityId: 'act-77', inviteCode: 'HOTCODE' },
  });
  page.onLoad({}); // 冷启动无参（模拟已在后台）
  page.collectActivityShareLanding();
  assert.deepEqual(calls.staged, ['HOTCODE'], '热启动补取到邀请码');
  page.consumePendingShareActivity();
  assert.deepEqual(calls.loadedDetails, ['act-77']);
});

test('同一落地参数重复 onShow 不重复暂存、不重复弹详情', () => {
  const { page, calls } = createPageEnv(INDEX_JS, { loggedIn: false });
  page.onLoad({ activityId: 'act-11', inviteCode: 'FRIEND1' });
  page.collectActivityShareLanding();
  page.collectActivityShareLanding();
  assert.equal(calls.staged.length, 1, '邀请码只暂存一次（先到先得 + key 去重）');
  page.consumePendingShareActivity();
  page.consumePendingShareActivity();
  assert.equal(calls.loadedDetails.length, 1, '详情只打开一次');
});

test('不同活动的分享落地到不同详情，不混到同一活动', () => {
  const a = createPageEnv(INDEX_JS, { loggedIn: false });
  a.page.onLoad({ activityId: 'act-11', inviteCode: 'X' });
  a.page.consumePendingShareActivity();
  const b = createPageEnv(INDEX_JS, { loggedIn: false });
  b.page.onLoad({ activityId: 'act-13', inviteCode: 'X' });
  b.page.consumePendingShareActivity();
  assert.deepEqual(a.calls.loadedDetails, ['act-11']);
  assert.deepEqual(b.calls.loadedDetails, ['act-13']);
});

test('无邀请码的普通扫码进入：不暂存、不绑定，仍可打开活动', () => {
  const { page, calls } = createPageEnv(INDEX_JS, { loggedIn: true });
  page.onLoad({ activityId: 'act-20' });
  assert.equal(calls.staged.length, 0, '无码不暂存');
  assert.equal(calls.binds.length, 0, '无码不绑定');
  page.consumePendingShareActivity();
  assert.deepEqual(calls.loadedDetails, ['act-20'], '活动照常打开');
});

test('页面 onShareAppMessage：详情态/打卡态分别取到正确活动', async () => {
  const { page } = createPageEnv(INDEX_JS, { loggedIn: true });
  await Promise.resolve(); // 让 refreshShareInviteCode 的 promise 落地（onLoad 未触发，直接构造数据）
  page.data.shareInviteCode = 'MYCODE1';
  page.data.selectedActivity = { id: 'act-55', title: '详情活动', coverImage: 'd.png' };
  let share = page.onShareAppMessage();
  assert.ok(share.path.includes('activityId=act-55'));
  assert.ok(share.path.includes('inviteCode=MYCODE1'));

  page.data.isPolaroidOpen = true;
  page.data.currentRecord = { activityId: 'act-66', activityTitle: '打卡活动', coverImage: 'p.png' };
  share = page.onShareAppMessage();
  assert.ok(share.path.includes('activityId=act-66'), '打卡流程分享的是当前正在记录的活动');
  assert.ok(share.title.includes('打卡活动'));
});

/* ---------- 4. 组件分享入口 ---------- */

test('详情页组件有 open-type=share 邀请按钮，且不触发落库', () => {
  assert.ok(MODAL_WXML.includes('open-type="share"'), '详情弹窗有分享按钮');
  assert.ok(MODAL_WXML.includes('邀请好友一起玩'), '分享按钮文案正确');
  assert.ok(MODAL_JS.includes('onShareTap'), '组件有分享事件方法');
  assert.ok(!MODAL_JS.includes('commitFootprint'), '组件分享不写记录');
});

test('详情页分享入口前置于标题下方，长说明不遮挡分享', () => {
  const headerIdx = MODAL_WXML.indexOf('class="sheet-header"');
  const shareIdx = MODAL_WXML.indexOf('open-type="share"');
  const stepsIdx = MODAL_WXML.indexOf('class="steps-section"');
  const recordIdx = MODAL_WXML.indexOf('记录这次陪玩');
  assert.ok(headerIdx >= 0 && shareIdx > headerIdx, '分享在标题区域之后');
  assert.ok(shareIdx < stepsIdx, '分享在玩法步骤之前，无需读完全文');
  assert.ok(recordIdx > shareIdx, '记录入口仍保留在底部操作区');
  const wxss = read('components/activity-modal/activity-modal.wxss');
  assert.ok(wxss.includes('.share-entry'), '前置分享入口有独立布局样式');
});

test('拍立得组件有可选分享按钮，取消/分享不影响打卡保存', () => {
  assert.ok(POLAROID_WXML.includes('open-type="share"'), '打卡弹窗有分享按钮');
  assert.ok(POLAROID_WXML.includes('邀请好友一起玩'), '分享按钮文案正确');
  assert.ok(POLAROID_JS.includes('onShareTap'), '组件有分享事件方法');
  // 分享方法只发事件，不触碰保存/关闭/落库守卫
  const m = POLAROID_JS.match(/onShareTap\(\)\s*\{([\s\S]*?)\n    \}/);
  assert.ok(m && m[1].includes("triggerEvent('share'"), '分享仅发事件');
  assert.ok(!/onShareTap[\s\S]{0,120}handleSaveFootprint/.test(POLAROID_JS), '分享不联动保存');
});

/* ---------- 5. 路由与既有链路保护 ---------- */

test('落地页 index/vault 均为 TabBar 页，分享后不强制跳个人中心', () => {
  const tabPaths = APP_JSON.tabBar.list.map((t) => 'pages/' + t.pagePath.replace('pages/', ''));
  assert.ok(tabPaths.includes('pages/index/index'));
  assert.ok(tabPaths.includes('pages/vault/vault'));
  assert.ok(INDEX_JS.includes('onShareAppMessage'), '首页可生成分享内容');
  assert.ok(VAULT_JS.includes('onShareAppMessage'), '宝库可生成分享内容');
});

test('两个详情承载页组件注册齐全（详情弹窗 + 拍立得）', () => {
  [INDEX_JSON, VAULT_JSON].forEach((cfg) => {
    assert.ok(cfg.usingComponents['activity-modal'], '注册详情弹窗');
    assert.ok(cfg.usingComponents['polaroid-modal'], '注册拍立得弹窗');
  });
});

test('复用现有邀请体系：仍走 invite-store / invite-flow / invite-api，无第二套', () => {
  [INDEX_JS, VAULT_JS].forEach((src) => {
    assert.ok(src.includes('utils/invite-store'), '复用邀请码暂存');
    assert.ok(src.includes('utils/invite-flow'), '复用登录绑定协调器');
    assert.ok(src.includes('utils/invite-api'), '复用邀请信息接口');
    assert.ok(src.includes('utils/activity-share'), '分享路径统一工具');
  });
  // 未新增后端奖励接口/字段：分享工具是纯字符串/结构处理，不发任何网络请求
  const shareSrc = read('utils/activity-share.js');
  assert.ok(shareSrc.includes('buildActivitySharePath'), '工具只构建路径');
  assert.ok(!shareSrc.includes('wx.'), '工具不调用任何 wx API');
  assert.ok(!/\bfetch\s*\(|\brequest\s*\(/.test(shareSrc), '工具不发请求');
});
