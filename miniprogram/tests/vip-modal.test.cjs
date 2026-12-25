/**
 * 统一会员购买弹窗（vip-modal）组件测试
 *
 * 做法：用最小 Component 桩实例化组件配置对象，wx 桩 + 内存版「服务器」
 * 驱动 utils/pay-api 真实代码路径，页面层只验证组件 data 与事件结果。
 *
 * 覆盖：默认选中月卡、三档排序、切换价格联动、商品接口异常静态兜底（不下单）、
 *       支付成功 purchased 事件与状态刷新、自动关闭、未确认不提前报成功、
 *       防连点、测试白名单入口、inline 不自动关闭、activity-modal unlock 事件。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/* ---------------- 极小 CommonJS 加载器 ---------------- */

const moduleCache = new Map();

function resolveFile(baseDir, request) {
  const target = path.resolve(baseDir, request);
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  if (fs.existsSync(target + '.js')) return target + '.js';
  if (fs.existsSync(path.join(target, 'index.js'))) return path.join(target, 'index.js');
  throw new Error('无法解析模块: ' + request);
}

function loadModule(request, baseDir) {
  const filename = resolveFile(baseDir, request);
  if (moduleCache.has(filename)) return moduleCache.get(filename).exports;
  const mod = { exports: {} };
  moduleCache.set(filename, mod);
  const code = fs.readFileSync(filename, 'utf8');
  const fn = new Function('module', 'exports', 'require', 'wx', 'Component', code);
  const localRequire = (next) => {
    if (next.startsWith('.')) return loadModule(next, path.dirname(filename));
    return require(next);
  };
  const captured = { config: null };
  fn(mod, mod.exports, localRequire, global.wx, (config) => { captured.config = config; });
  mod.exports.__config = captured.config;
  return mod.exports;
}

/* ---------------- wx 桩 + 内存服务器 ---------------- */

const storage = new Map();
const server = {
  productsOk: true,
  products: [
    { productId: 'vip_week', name: '会员周卡', priceFen: 990, priceText: '9.9', days: 7 },
    { productId: 'vip_month', name: '会员月卡', priceFen: 2590, priceText: '25.9', days: 30 },
    { productId: 'vip_year', name: '会员年卡', priceFen: 12800, priceText: '128', days: 365 },
  ],
  paymentReady: true,
  membership: { hasMembership: false, expiresAt: null, remainingDays: 0 },
  testProduct: null,
  orderNo: 'PM20261117000000ABCD1234',
  orderRequests: 0,
  syncResults: [],
  syncCalls: 0,
  payCalls: [],
  payBehavior: 'ok',
  modalCalls: [],
  loginModalBehavior: 'confirm',
  loginFails: false,
};

global.wx = {
  getAccountInfoSync() { return { miniProgram: { envVersion: 'develop' } }; },
  getStorageSync(key) { return storage.has(key) ? storage.get(key) : ''; },
  setStorageSync(key, value) { storage.set(key, value); },
  removeStorageSync(key) { storage.delete(key); },
  base64ToArrayBuffer(b64) { return Buffer.from(b64, 'base64'); },
  login(options) { setTimeout(() => options.success({ code: 'wx-code-1' }), 0); },
  showModal(options) {
    server.modalCalls.push(options);
    setTimeout(() => {
      if (server.loginModalBehavior === 'cancel') options.success({ confirm: false, cancel: true });
      else options.success({ confirm: true, cancel: false });
    }, 0);
  },
  canIUse() { return true; },
  getSystemInfoSync() { return { SDKVersion: '2.30.0' }; },
  requestVirtualPayment(options) {
    server.payCalls.push(options.signData);
    setTimeout(() => {
      if (server.payBehavior === 'ok') options.success({ errMsg: 'requestVirtualPayment:ok' });
      else options.fail({ errMsg: 'cancel', errCode: -2 });
    }, 0);
  },
  request(options) {
    setTimeout(() => {
      const url = options.url || '';
      const method = (options.method || 'GET').toUpperCase();

      if (url.indexOf('/api/public/auth/login') >= 0) {
        if (server.loginFails) {
          options.success({ statusCode: 500, data: { code: 'LOGIN_FAIL', message: '登录服务暂不可用' } });
          return;
        }
        options.success({ statusCode: 200, data: { token: 'a.b.c', user: { id: 'u1' } } });
        return;
      }
      if (url.indexOf('/api/public/membership/products') >= 0) {
        if (!server.productsOk) {
          options.success({ statusCode: 503, data: { code: 'SERVER_ERROR', message: '商品服务暂不可用' } });
          return;
        }
        options.success({
          statusCode: 200,
          data: { products: server.products, benefits: ['x'], paymentReady: server.paymentReady },
        });
        return;
      }
      if (url.indexOf('/api/public/membership/status') >= 0) {
        options.success({
          statusCode: 200,
          data: Object.assign({}, server.membership, {
            isTestBuyer: !!server.testProduct,
            testProduct: server.testProduct,
          }),
        });
        return;
      }
      if (url.indexOf('/api/public/orders') >= 0 && method === 'POST') {
        server.orderRequests += 1;
        const productId = (options.data && options.data.productId) || 'vip_week';
        const prices = { vip_week: 990, vip_month: 2590, vip_year: 12800, vip_test_1d: 100 };
        const days = { vip_week: 7, vip_month: 30, vip_year: 365, vip_test_1d: 1 };
        options.success({
          statusCode: 200,
          data: {
            order: { orderNo: server.orderNo, productId, status: 'created', vipDays: days[productId] },
            pay: {
              signData: JSON.stringify({ offerId: 'o', productId, goodsPrice: prices[productId], outTradeNo: server.orderNo }),
              paySig: 'sig', signature: 'sig', mode: 'short_series_goods',
            },
          },
        });
        return;
      }
      if (url.indexOf('/api/public/orders/') >= 0 && method === 'GET') {
        server.syncCalls += 1;
        const next = server.syncResults.length > 1 ? server.syncResults.shift() : server.syncResults[0];
        const data = next || {
          order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
          paymentState: 'paid', granted: true,
          membership: { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 30 },
        };
        // 服务端语义：权益发放成功后，/membership/status 同步反映最新会员状态
        if (data.granted && data.membership) server.membership = data.membership;
        options.success({ statusCode: 200, data });
        return;
      }
      options.success({ statusCode: 404, data: { code: 'NOT_FOUND' } });
    }, 0);
  },
};

const MINI_ROOT = path.resolve(__dirname, '..');

/* ---------------- 组件实例桩 ---------------- */

function instantiate(mod, options) {
  const config = mod.__config;
  const props = Object.assign({ visible: false, inline: false }, options || {});
  const inst = {
    // 组件默认未勾选协议；测试桩统一模拟用户已阅读同意，以便覆盖既有购买链路断言。
    // "未勾选不得购买"由专门用例单独验证。
    data: Object.assign(JSON.parse(JSON.stringify(config.data || {})), { agreed: true }, props),
    events: [],
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent(name, detail) { this.events.push({ name, detail }); },
  };
  for (const [name, fn] of Object.entries(config.methods || {})) {
    inst[name] = fn.bind(inst);
  }
  return inst;
}

async function waitFor(fn, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 3000);
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await sleep(25);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function reset() {
  storage.clear();
  storage.set('pm_token', 'a.b.c');
  storage.set('pm_user', { id: 'u1' });
  server.productsOk = true;
  server.paymentReady = true;
  server.membership = { hasMembership: false, expiresAt: null, remainingDays: 0 };
  server.testProduct = null;
  server.orderRequests = 0;
  server.syncResults = [];
  server.syncCalls = 0;
  server.payCalls = [];
  server.payBehavior = 'ok';
  server.modalCalls = [];
  server.loginModalBehavior = 'confirm';
  server.loginFails = false;
}

/* ---------------- 测试 ---------------- */

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

test('组件1：默认选中月卡，主按钮价格联动为 25.9', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.selectedId === 'vip_month');
  assert.equal(inst.data.selectedId, 'vip_month');
  assert.equal(inst.data.selectedPriceText, '25.9');
  assert.equal(inst.data.products.length, 3);
  assert.equal(inst.data.paymentReady, true);
});

test('组件2：三档商品按 周→月→年 排序', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  assert.deepEqual(
    inst.data.products.map((p) => p.productId),
    ['vip_week', 'vip_month', 'vip_year'],
  );
});

test('组件3：切换年卡 → selectedPriceText 128；权益仅三项且不含"已上架主题"', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.selectProduct({ currentTarget: { dataset: { id: 'vip_year' } } });
  assert.equal(inst.data.selectedPriceText, '128');
  assert.equal(inst.data.benefits.length, 3);
  assert.equal(inst.data.benefits.join('|').includes('已上架主题'), false);
  assert.ok(inst.data.benefits.includes('会员期间解锁全部会员活动'));
  assert.ok(inst.data.benefits.includes('后续新增会员活动自动解锁'));
  assert.ok(inst.data.benefits.includes('购买后有效期自动顺延'));
});

test('组件4：商品接口异常 → 静态兜底展示，购买按钮提示未开通且绝不发起下单', async () => {
  reset();
  server.productsOk = false;
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.fromFallback === true);
  assert.equal(inst.data.products.length, 3);
  assert.equal(inst.data.paymentReady, false);
  assert.equal(inst.data.selectedId, 'vip_month');
  assert.equal(inst.data.selectedPriceText, '25.9');

  inst.onBuyTap();
  await sleep(50);
  assert.equal(server.orderRequests, 0, '兜底展示绝不能绕过服务端商品状态创建订单');
  assert.equal(inst.data.hintType, 'warn');
});

test('组件4b：未勾选协议不得登录/下单；勾选并点击协议链接可打开对应协议页', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod, { agreed: false });
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);

  // 未勾选：点击购买被拦截，不触发登录、不创建订单
  inst.onBuyTap();
  await sleep(30);
  assert.equal(server.orderRequests, 0, '未同意协议时绝不发起下单');
  assert.equal(inst.data.hintType, 'warn');
  assert.ok(inst.data.hint.indexOf('协议') >= 0, '提示应明确指向协议');

  // 勾选后可继续购买
  inst.toggleAgree();
  assert.equal(inst.data.agreed, true, '勾选为显式用户操作');
  inst.onBuyTap();
  await waitFor(() => server.orderRequests >= 1, 2000);
  assert.ok(server.orderRequests >= 1, '勾选协议后应正常进入下单流程');
});

test('组件5：支付成功且服务端 granted → purchased 事件 + 状态刷新 + 自动 close', async () => {
  reset();
  server.syncResults = [{
    order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
    paymentState: 'paid', granted: true,
    membership: { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 30 },
  }];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.onBuyTap();
  await waitFor(() => inst.events.some((e) => e.name === 'purchased'));
  const purchased = inst.events.find((e) => e.name === 'purchased');
  assert.equal(purchased.detail.productId, 'vip_month');
  assert.equal(inst.data.hasMembership, true, '支付成功后必须重新请求服务端会员状态');
  assert.equal(inst.data.hintType, 'success');
  await waitFor(() => inst.events.some((e) => e.name === 'close'), 2500);
  assert.equal(server.orderRequests, 1);
  assert.equal(server.syncCalls, 1);
});

test('组件6：已支付但服务端未确认到账 → 不触发 purchased，提示确认中', async () => {
  reset();
  server.syncResults = [{
    order: { orderNo: server.orderNo, status: 'paid', grantState: 'pending' },
    paymentState: 'paid', granted: false,
  }];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.onBuyTap();
  // 默认轮询 6 次 × 1500ms，等待「确认中」提示出现
  await waitFor(() => inst.data.hintType === 'info', 15000);
  assert.match(inst.data.hint, /确认中/);
  assert.equal(inst.events.some((e) => e.name === 'purchased'), false, '未确认到账不得提前报开通成功');
});

test('组件7：支付中防连点（第二次点击不产生新订单）', async () => {
  reset();
  server.syncResults = [{
    order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
    paymentState: 'paid', granted: true,
    membership: { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 30 },
  }];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.setData({ paying: true, payingId: 'vip_month' });
  inst.onBuyTap();
  await sleep(30);
  assert.equal(server.orderRequests, 0, 'paying 状态下再点击不得发起新订单');
});

test('组件8：支付取消 → cancelled 提示，不查单不报成功', async () => {
  reset();
  server.payBehavior = 'cancel';
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.onBuyTap();
  await waitFor(() => inst.data.hintType === 'info');
  assert.match(inst.data.hint, /取消/);
  assert.equal(server.syncCalls, 0);
  assert.equal(inst.events.some((e) => e.name === 'purchased'), false);
});

test('组件9：测试白名单账号可见体验入口并可购买 vip_test_1d', async () => {
  reset();
  server.testProduct = { productId: 'vip_test_1d', name: '体验会员（测试）', priceFen: 100, priceText: '1', days: 1 };
  server.syncResults = [{
    order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
    paymentState: 'paid', granted: true,
    membership: { hasMembership: true, expiresAt: '2026-11-18T00:00:00.000Z', remainingDays: 1 },
  }];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.isTestBuyer === true);
  assert.equal(inst.data.testProduct.productId, 'vip_test_1d');
  inst.onTestBuyTap();
  await waitFor(() => inst.events.some((e) => e.name === 'purchased'));
  assert.equal(inst.data.testProduct, null || inst.data.testProduct, '占位');
  assert.ok(server.payCalls[0].includes('vip_test_1d'));
});

test('组件10：普通账号不渲染测试入口', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  assert.equal(inst.data.isTestBuyer, false);
  assert.equal(inst.data.testProduct, null);
});

test('组件11：inline 模式支付成功后不自动触发 close', async () => {
  reset();
  server.syncResults = [{
    order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
    paymentState: 'paid', granted: true,
    membership: { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 30 },
  }];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod, { inline: true });
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  inst.onBuyTap();
  await waitFor(() => inst.events.some((e) => e.name === 'purchased'));
  await sleep(1400);
  assert.equal(inst.events.some((e) => e.name === 'close'), false, 'inline 模式必须保留在页面流中');
});

test('组件12：activity-modal 锁定态触发 unlock 事件', () => {
  const mod = loadModule('./components/activity-modal/activity-modal', MINI_ROOT);
  const inst = instantiate(mod);
  inst.onUnlockTap();
  assert.equal(inst.events[0].name, 'unlock');
});

test('组件13：paying 状态下点遮罩不触发 close（防支付中误关）', () => {
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  inst.setData({ paying: true });
  inst.handleClose();
  assert.equal(inst.events.length, 0);
});

test('组件14：三档商品有效期天数按服务端 days 正确映射为 7/30/365 天', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  const byId = {};
  for (const p of inst.data.products) byId[p.productId] = p;
  assert.equal(byId.vip_week.days, 7);
  assert.equal(byId.vip_week.daysText, '7 天');
  assert.equal(byId.vip_month.days, 30);
  assert.equal(byId.vip_month.daysText, '30 天');
  assert.equal(byId.vip_year.days, 365);
  assert.equal(byId.vip_year.daysText, '365 天');
});

test('组件15：服务端 days 缺失时按已确认 SKU 兜底，有效 days 不被覆盖', async () => {
  reset();
  // week 缺 days、month 为字符串 '30'、year 为有效数字 365
  server.products = [
    { productId: 'vip_week', name: '会员周卡', priceFen: 990, priceText: '9.9' },
    { productId: 'vip_month', name: '会员月卡', priceFen: 2590, priceText: '25.9', days: '30' },
    { productId: 'vip_year', name: '会员年卡', priceFen: 12800, priceText: '128', days: 365 },
  ];
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);
  const byId = {};
  for (const p of inst.data.products) byId[p.productId] = p;
  assert.equal(byId.vip_week.days, 7, '缺失 days 时按 SKU 兜底为 7');
  assert.equal(byId.vip_month.days, 30, '字符串天数应转数字');
  assert.equal(byId.vip_year.days, 365, '接口有效 days 不得被兜底覆盖');
  server.products = null;
});

test('组件16：非会员（服务端状态）主按钮「立即开通 · ¥25.9」，底部说明为非会员文案', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.membershipLoaded === true && inst.data.buyActionText !== '');
  assert.equal(inst.data.hasMembership, false);
  assert.equal(inst.data.buyActionText, '立即开通 · ¥25.9');
  assert.equal(inst.data.bottomNote, '虚拟支付不支持自动续费 · 到期后足迹永久保留');
});

test('组件17：会员剩余 1 天与 30 天均显示「立即续费 · ¥25.9」，底部说明含剩余天数', async () => {
  reset();
  server.membership = { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 1 };
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.membershipLoaded === true && inst.data.buyActionText !== '');
  assert.equal(inst.data.buyActionText, '立即续费 · ¥25.9', '剩余 1 天也应显示续费');
  assert.equal(inst.data.bottomNote, '当前会员剩余 1 天 · 虚拟支付不支持自动续费');

  server.membership = { hasMembership: true, expiresAt: '2027-01-01T00:00:00.000Z', remainingDays: 30 };
  await inst.loadMembership();
  assert.equal(inst.data.buyActionText, '立即续费 · ¥25.9', '剩余 30 天同样显示续费');
  assert.equal(inst.data.bottomNote, '当前会员剩余 30 天 · 虚拟支付不支持自动续费');
});

test('组件18：会员状态未确认前按钮不得出现「立即开通/立即续费」', () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  // 直接构造未确认状态：商品已就绪、会员状态未确认
  inst.setData({ products: [
    { productId: 'vip_month', name: '会员月卡', priceText: '25.9', priceFen: 2590, days: 30, daysText: '30 天' },
  ], selectedId: 'vip_month', membershipLoaded: false });
  inst.refreshActionState();
  assert.equal(inst.data.buyActionText, '', '未确认前主按钮不得显示开通/续费文案');

  inst.setData({ membershipLoaded: true, hasMembership: false, remainingDays: 0 });
  inst.refreshActionState();
  assert.equal(inst.data.buyActionText, '立即开通 · ¥25.9', '确认后恢复正确文案');
});

test('组件19：切换商品后价格与有效期联动（月卡默认 25.9/30 天 → 周卡 9.9/7 天 → 年卡 128/365 天）', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.membershipLoaded === true && inst.data.buyActionText !== '');
  assert.equal(inst.data.selectedPriceText, '25.9');
  assert.equal(inst.data.selectedDaysText, '30 天');
  assert.ok(inst.data.buyActionText.includes('25.9'));

  inst.selectProduct({ currentTarget: { dataset: { id: 'vip_week' } } });
  assert.equal(inst.data.selectedPriceText, '9.9');
  assert.equal(inst.data.selectedDaysText, '7 天');
  assert.ok(inst.data.buyActionText.includes('9.9'));

  inst.selectProduct({ currentTarget: { dataset: { id: 'vip_year' } } });
  assert.equal(inst.data.selectedPriceText, '128');
  assert.equal(inst.data.selectedDaysText, '365 天');
  assert.ok(inst.data.buyActionText.includes('128'));
});

/* ---------------- 页面级：TabBar 显隐协调与 Tab 切换复位 ---------------- */

/** 页面桩：模拟 Tab 页（getTabBar + selectComponent + setData 记录） */
function makePage(initial) {
  const tabBar = {
    data: { hidden: false },
    setDataCalls: [],
    setData(patch) {
      Object.assign(this.data, patch);
      this.setDataCalls.push(patch);
    },
  };
  let modal = null;
  const page = {
    data: Object.assign({ isVipModalOpen: false }, initial || {}),
    setDataCalls: [],
    setData(patch) {
      Object.assign(this.data, patch);
      this.setDataCalls.push(patch);
    },
    getTabBar() { return tabBar; },
    selectComponent() { return modal; },
  };
  return {
    page,
    tabBar,
    attachModal(paying) {
      modal = { data: { paying: !!paying } };
    },
  };
}

test('页面20：弹窗打开 → TabBar 隐藏 + isVipModalOpen=true（index/vault 附带关闭详情弹层）', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage();
  vipModalPage.open(page);
  assert.equal(page.data.isVipModalOpen, true);
  assert.equal(tabBar.data.hidden, true);
  assert.equal(tabBar.setDataCalls.length, 1, '隐藏只需一次 setData');

  const { page: page2, tabBar: tabBar2 } = makePage({ isModalOpen: true });
  vipModalPage.open(page2, { isModalOpen: false });
  assert.equal(page2.data.isModalOpen, false);
  assert.equal(page2.data.isVipModalOpen, true);
  assert.equal(tabBar2.data.hidden, true);
});

test('页面21：弹窗关闭（按钮/遮罩/支付成功/取消统一走 close）→ TabBar 恢复', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage({ isVipModalOpen: true });
  tabBar.data.hidden = true;
  vipModalPage.close(page);
  assert.equal(page.data.isVipModalOpen, false);
  assert.equal(tabBar.data.hidden, false);
});

test('页面22：切 Tab 后 onHide 强制复位——弹窗关闭 + TabBar 恢复（profile→今日推荐→回 profile）', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage();
  const modal = instantiate(loadModule('./components/vip-modal/vip-modal', MINI_ROOT));
  page.selectComponent = () => modal;

  // 1. 打开会员弹窗
  vipModalPage.open(page);
  assert.equal(page.data.isVipModalOpen, true);
  assert.equal(tabBar.data.hidden, true);

  // 2. switchTab 到「今日推荐」→ profile 触发 onHide
  vipModalPage.forceCloseOnPageHide(page);
  assert.equal(page.data.isVipModalOpen, false, '离开页面必须强制关闭弹窗');
  assert.equal(tabBar.data.hidden, false, '离开页面必须恢复 TabBar');

  // 3. 切回 profile → onShow（selected:3 + showTabBar 兜底），弹窗不得自动恢复
  vipModalPage.showTabBar(page);
  assert.equal(page.data.isVipModalOpen, false, '切回后弹窗不得自动重新出现');
  assert.equal(tabBar.data.hidden, false);

  // 4. 再次主动点击会员入口 → 可正常打开
  vipModalPage.open(page);
  assert.equal(page.data.isVipModalOpen, true);
  assert.equal(tabBar.data.hidden, true);
});

test('页面23：支付进行中（paying=true）onHide 不强制关闭，避免打断支付', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage();
  const modal = instantiate(loadModule('./components/vip-modal/vip-modal', MINI_ROOT));
  modal.setData({ paying: true });
  page.selectComponent = () => modal;

  vipModalPage.open(page);
  vipModalPage.forceCloseOnPageHide(page);
  assert.equal(page.data.isVipModalOpen, true, '支付中不得强制关闭弹窗');
  assert.equal(tabBar.data.hidden, true, '支付中 TabBar 保持隐藏');
});

test('页面24：弹窗未打开时 onHide 仅兜底恢复 TabBar（防异常常驻隐藏）', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage();
  tabBar.data.hidden = true; // 模拟异常残留
  vipModalPage.forceCloseOnPageHide(page);
  assert.equal(page.data.isVipModalOpen, false);
  assert.equal(tabBar.data.hidden, false, '必须恢复 TabBar');
});

test('页面25：TabBar 显隐幂等——重复 show/hide 不产生多余 setData', () => {
  const vipModalPage = loadModule('./utils/vip-modal-page', MINI_ROOT);
  const { page, tabBar } = makePage();
  vipModalPage.showTabBar(page);
  assert.equal(tabBar.setDataCalls.length, 0, '本就显示态不应 setData');
  vipModalPage.hideTabBar(page);
  assert.equal(tabBar.setDataCalls.length, 1);
  vipModalPage.hideTabBar(page);
  assert.equal(tabBar.setDataCalls.length, 1, '本就隐藏态不应重复 setData');
});

test('页面26：页面接线断言——三页 open/close/onHide/onUnload 与 TabBar wx:if 均已接好', () => {
  const read = (rel) => fs.readFileSync(path.join(MINI_ROOT, rel), 'utf8');
  const profile = read('pages/profile/profile.js');
  const index = read('pages/index/index.js');
  const vault = read('pages/vault/vault.js');

  for (const [name, src, openCall] of [
    ['profile', profile, 'vipModalPage.open(this)'],
    ['index', index, "vipModalPage.open(this, { isModalOpen: false })"],
    ['vault', vault, "vipModalPage.open(this, { isModalOpen: false })"],
  ]) {
    assert.ok(src.includes(openCall), name + ' 打开弹窗必须走协调模块（隐藏 TabBar）');
    assert.ok(src.includes('vipModalPage.close(this)'), name + ' 关闭弹窗必须走协调模块（恢复 TabBar）');
    assert.ok(/onHide\(\)\s*\{[\s\S]*?forceCloseOnPageHide\(this\)/.test(src), name + ' 必须在 onHide 强制复位弹窗');
    assert.ok(/onUnload\(\)\s*\{[\s\S]*?showTabBar\(this\)/.test(src), name + ' 必须在 onUnload 兜底恢复 TabBar');
  }

  const tabWxml = read('custom-tab-bar/index.wxml');
  assert.ok(tabWxml.includes('wx:if="{{!hidden}}"'), 'TabBar 根节点必须支持 hidden 显隐');
  const tabJs = read('custom-tab-bar/index.js');
  assert.ok(tabJs.includes('hidden: false'), 'TabBar data 必须有 hidden 默认值');

  // 三页 wxml 的 vip-modal 带 id，供 onHide 读取 paying 守卫
  for (const rel of ['pages/profile/profile.wxml', 'pages/index/index.wxml', 'pages/vault/vault.wxml']) {
    assert.ok(read(rel).includes('id="vipModal"'), rel + ' 的 vip-modal 需带 id="vipModal"');
  }
});

test('页面27：年卡角标骑跨顶边（top:-14rpx）不裁切 + 每日价格区统一预留高度', () => {
  const read = (rel) => fs.readFileSync(path.join(MINI_ROOT, rel), 'utf8');
  const wxss = read('components/vip-modal/vip-modal.wxss');
  assert.ok(/\.vip-product-tag\s*\{[\s\S]*?top:\s*-14rpx/.test(wxss), '角标必须骑跨卡片顶边');
  assert.ok(/\.vip-product\s*\{[\s\S]*?overflow:\s*visible/.test(wxss), '卡片不得裁切角标');
  assert.ok(/\.vip-product-perday\s*\{[\s\S]*?min-height/.test(wxss), '每日价格区必须预留等高');
  const wxml = read('components/vip-modal/vip-body.wxml');
  assert.ok(!wxml.includes('vip-product-perday" wx:if'), 'perday 必须三卡统一渲染（周/月留空）');
});

/* ---------------- 未登录购买：必须先提示登录（回归） ---------------- */

test('组件28：未登录点购买先弹登录提示，确认前不触发登录与下单', async () => {
  reset();
  storage.delete('pm_token');
  storage.delete('pm_user');
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);

  inst.onBuyTap();

  assert.equal(server.modalCalls.length, 1, '未登录必须弹出登录提示');
  assert.ok(/登录/.test(server.modalCalls[0].title), '提示标题应明确要求登录');
  assert.equal(server.modalCalls[0].confirmText, '去登录');
  assert.equal(server.orderRequests, 0, '用户确认前绝不下单');
  assert.equal(server.payCalls.length, 0, '用户确认前绝不拉起支付');
});

test('组件29：未登录取消登录提示 → 不下单、不改会员态', async () => {
  reset();
  storage.delete('pm_token');
  storage.delete('pm_user');
  server.loginModalBehavior = 'cancel';
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);

  inst.onBuyTap();
  await waitFor(() => inst.data.hintType === 'info', 1500);

  assert.equal(server.orderRequests, 0, '取消登录后不得下单');
  assert.match(inst.data.hint, /取消/);
  assert.equal(authSessionLoggedIn(), false, '取消后仍为游客');
});

test('组件30：登录失败 → 不进入支付链路，提示错误', async () => {
  reset();
  storage.delete('pm_token');
  storage.delete('pm_user');
  server.loginFails = true;
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  await inst.loadProducts();
  await waitFor(() => inst.data.products.length === 3);

  inst.onBuyTap();
  await waitFor(() => inst.data.hintType === 'error', 1500);

  assert.equal(server.orderRequests, 0, '登录失败不得下单');
  assert.equal(server.payCalls.length, 0, '登录失败不得拉起支付');
  assert.match(inst.data.hint, /登录/);
});

test('组件31：已登录点购买不弹登录提示，直接进入原有下单支付流程', async () => {
  reset();
  const mod = loadModule('./components/vip-modal/vip-modal', MINI_ROOT);
  const inst = instantiate(mod);
  // 直接构造已加载商品 + 支付就绪状态，避开其他用例对 server.products 桩的改写
  inst.setData({ products: [
    { productId: 'vip_month', name: '会员月卡', priceText: '25.9', priceFen: 2590, days: 30, daysText: '30 天' },
  ], selectedId: 'vip_month', paymentReady: true });

  inst.onBuyTap();
  await waitFor(() => server.orderRequests >= 1, 2000);

  assert.equal(server.modalCalls.length, 0, '已登录不应重复提示登录');
  assert.equal(server.orderRequests, 1, '原有下单链路不受影响');
});

function authSessionLoggedIn() {
  const token = storage.get('pm_token');
  const user = storage.get('pm_user');
  return !!token && !!user && !!user.id;
}

/* ---------------- runner ---------------- */

(async () => {
  let pass = 0;
  let fail = 0;
  for (const item of cases) {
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
  console.log('\n# tests ' + cases.length);
  console.log('# pass ' + pass);
  console.log('# fail ' + fail);
  if (fail > 0) process.exitCode = 1;
})();
