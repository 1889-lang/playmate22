/**
 * 第一期会员支付页隔离测试（小程序端）
 *
 * 运行：node miniprogram/tests/membership.test.cjs
 *
 * 做法：不启动微信开发者工具，用最小 wx 桩 + 内存版「服务器」跑
 * utils/pay-api.js 的真实代码路径（含 user-request 的登录态、request 的重试、
 * pollUntilGranted 的轮询分支），页面层只验证 data 映射结果。
 *
 * 覆盖：三种商品展示、支付成功刷新状态、支付取消不改权益、已是会员顺延、
 *       会员到期状态、signData 原样透传、基础库过低、服务端未配置支付、
 *       支付成功但发货延迟、下单失败不拉起支付。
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
  const fn = new Function('module', 'exports', 'require', 'wx', code);
  const localRequire = (next) => {
    if (next.startsWith('.')) return loadModule(next, path.dirname(filename));
    return require(next);
  };
  fn(mod, mod.exports, localRequire, global.wx);
  return mod.exports;
}

/* ---------------- wx 桩 ---------------- */

const storage = new Map();
const server = {
  products: [
    { productId: 'vip_week', name: '会员周卡', priceFen: 990, priceText: '9.9', days: 7 },
    { productId: 'vip_month', name: '会员月卡', priceFen: 2590, priceText: '25.9', days: 30 },
    { productId: 'vip_year', name: '会员年卡', priceFen: 12800, priceText: '128', days: 365 },
  ],
  paymentReady: true,
  membership: { hasMembership: false, expiresAt: null, remainingDays: 0 },
  /** 体验商品：服务端只对白名单账号下发，未授权时为 null */
  testProduct: null,
  /** 下单返回的订单号 */
  orderNo: 'PM20261113000000ABCD1234',
  createStatus: 200,
  createError: null,
  /** 查单结果序列：每次调用取下一个 */
  syncResults: [],
  syncCalls: 0,
  orderRequests: 0,
  payCalls: [],
  /** wx.requestVirtualPayment 的行为：ok | cancel | fail */
  payBehavior: 'ok',
  payErrCode: -1,
};

global.wx = {
  getAccountInfoSync() {
    return { miniProgram: { envVersion: 'develop' } };
  },
  getStorageSync(key) {
    return storage.has(key) ? storage.get(key) : '';
  },
  setStorageSync(key, value) {
    storage.set(key, value);
  },
  removeStorageSync(key) {
    storage.delete(key);
  },
  base64ToArrayBuffer(b64) {
    return Buffer.from(b64, 'base64');
  },
  login(options) {
    setTimeout(() => options.success({ code: 'wx-code-1' }), 0);
  },
  canIUse() {
    return true;
  },
  getSystemInfoSync() {
    return { SDKVersion: '2.30.0' };
  },
  requestVirtualPayment(options) {
    server.payCalls.push({
      signData: options.signData,
      paySig: options.paySig,
      signature: options.signature,
      mode: options.mode,
    });
    setTimeout(() => {
      if (server.payBehavior === 'ok') {
        options.success({ errMsg: 'requestVirtualPayment:ok' });
        return;
      }
      options.fail({
        errMsg: server.payBehavior === 'cancel' ? 'requestVirtualPayment:fail cancel' : 'requestVirtualPayment:fail',
        errCode: server.payBehavior === 'cancel' ? -2 : server.payErrCode,
      });
    }, 0);
  },
  request(options) {
    setTimeout(() => {
      const url = options.url || '';
      const method = (options.method || 'GET').toUpperCase();

      if (url.indexOf('/api/public/auth/login') >= 0) {
        options.success({ statusCode: 200, data: { token: 'a.b.c', user: { id: 'u1' } } });
        return;
      }

      if (url.indexOf('/api/public/membership/products') >= 0) {
        options.success({
          statusCode: 200,
          data: { products: server.products, benefits: ['会员期间解锁全部会员活动'], paymentReady: server.paymentReady },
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
        if (server.createStatus !== 200) {
          options.success({
            statusCode: server.createStatus,
            data: { code: server.createError, message: '下单失败' },
          });
          return;
        }
        const productId = (options.data && options.data.productId) || 'vip_week';
        const prices = { vip_week: 990, vip_month: 2590, vip_year: 12800, vip_test_1d: 100 };
        const days = { vip_week: 7, vip_month: 30, vip_year: 365, vip_test_1d: 1 };
        const goodsPrice = prices[productId] === undefined ? 990 : prices[productId];
        const vipDays = days[productId] === undefined ? 7 : days[productId];
        const signData = JSON.stringify({
          offerId: 'offer-test',
          buyQuantity: 1,
          env: 0,
          currencyType: 'CNY',
          productId: productId,
          goodsPrice: goodsPrice,
          outTradeNo: server.orderNo,
          attach: server.orderNo,
        });
        options.success({
          statusCode: 200,
          data: {
            order: {
              orderNo: server.orderNo,
              productId: productId,
              status: 'created',
              vipDays: vipDays,
              amount: (goodsPrice / 100).toFixed(2),
            },
            pay: { signData: signData, paySig: 'sig-abc', signature: 'sig-def', mode: 'short_series_goods', env: 0 },
          },
        });
        return;
      }

      if (url.indexOf('/api/public/orders/') >= 0 && method === 'GET') {
        server.syncCalls += 1;
        const next = server.syncResults.length > 1 ? server.syncResults.shift() : server.syncResults[0];
        options.success({
          statusCode: 200,
          data:
            next || {
              order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
              paymentState: 'paid',
              granted: true,
              membership: { hasMembership: true, expiresAt: '2026-12-13T00:00:00.000Z', remainingDays: 30 },
            },
        });
        return;
      }

      options.success({ statusCode: 404, data: { code: 'NOT_FOUND' } });
    }, 0);
  },
};

/* ---------------- 被测模块 ---------------- */

const MINI_ROOT = path.resolve(__dirname, '..');
const payApi = loadModule('./utils/pay-api', MINI_ROOT);

function reset() {
  storage.clear();
  // 预置有效 token，避免每个请求都走一遍 login
  storage.set('pm_token', 'a.b.c');
  storage.set('pm_user', { id: 'u1' });
  server.paymentReady = true;
  server.membership = { hasMembership: false, expiresAt: null, remainingDays: 0 };
  server.testProduct = null;
  server.createStatus = 200;
  server.createError = null;
  server.syncResults = [];
  server.syncCalls = 0;
  server.orderRequests = 0;
  server.payCalls = [];
  server.payBehavior = 'ok';
  server.payErrCode = -1;
}

/* ---------------- 测试 ---------------- */

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

test('小程序1：三种会员商品展示正确（价格与服务端一致，前端不硬编码）', async () => {
  reset();
  const res = await payApi.fetchProducts();
  assert.equal(res.ok, true);
  assert.equal(res.data.products.length, 3);

  // 页面层映射：天数文案由商品数据生成，不额外计算金额
  const mapped = res.data.products.map((item) => ({
    productId: item.productId,
    priceText: item.priceText,
    daysText: '有效期 ' + item.days + ' 天',
  }));
  assert.deepEqual(mapped[0], { productId: 'vip_week', priceText: '9.9', daysText: '有效期 7 天' });
  assert.deepEqual(mapped[1], { productId: 'vip_month', priceText: '25.9', daysText: '有效期 30 天' });
  assert.deepEqual(mapped[2], { productId: 'vip_year', priceText: '128', daysText: '有效期 365 天' });
});

test('小程序2：支付成功后刷新会员状态（以服务端返回为准）', async () => {
  reset();
  server.syncResults = [
    {
      order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
      paymentState: 'paid',
      granted: true,
      membership: { hasMembership: true, expiresAt: '2026-12-13T00:00:00.000Z', remainingDays: 30 },
    },
  ];

  const res = await payApi.purchase('vip_month');
  assert.equal(res.ok, true);
  assert.equal(res.data.granted, true);
  assert.equal(res.data.membership.hasMembership, true);
  assert.equal(res.data.membership.remainingDays, 30);

  // 支付只发生一次，查单一次即确认
  assert.equal(server.payCalls.length, 1);
  assert.equal(server.syncCalls, 1);
});

test('小程序3：支付取消不改变会员权益（不查单、不上报成功）', async () => {
  reset();
  server.payBehavior = 'cancel';

  const res = await payApi.purchase('vip_week');
  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.error.message, '已取消支付');
  assert.equal(server.syncCalls, 0, '取消支付不得去查单确认');

  const status = await payApi.fetchMembershipStatus();
  assert.equal(status.data.hasMembership, false);
});

test('小程序4：已是会员时购买，页面展示服务端顺延后的到期时间（前端不叠加）', async () => {
  reset();
  server.membership = { hasMembership: true, expiresAt: '2026-11-23T00:00:00.000Z', remainingDays: 10 };
  // 购买 30 天后：服务端在原到期（11-23）基础上顺延到 12-23
  server.syncResults = [
    {
      order: { orderNo: server.orderNo, status: 'paid', grantState: 'success' },
      paymentState: 'paid',
      granted: true,
      membership: { hasMembership: true, expiresAt: '2026-12-23T00:00:00.000Z', remainingDays: 40 },
    },
  ];

  const before = await payApi.fetchMembershipStatus();
  assert.equal(before.data.remainingDays, 10);

  const res = await payApi.purchase('vip_month');
  assert.equal(res.data.membership.remainingDays, 40, '必须使用服务端顺延后的天数');
});

test('小程序5：会员到期后页面状态为未开通', async () => {
  reset();
  server.membership = { hasMembership: false, expiresAt: null, remainingDays: 0 };
  const res = await payApi.fetchMembershipStatus();
  assert.equal(res.ok, true);
  assert.equal(res.data.hasMembership, false);
  assert.equal(res.data.expiresAt, null);
  assert.equal(res.data.remainingDays, 0);
});

test('小程序6：signData 原样透传给 wx.requestVirtualPayment（禁止二次序列化）', async () => {
  reset();
  await payApi.purchase('vip_week');
  assert.equal(server.payCalls.length, 1);
  const call = server.payCalls[0];

  // 键序必须与后端一致：任何 parse→stringify 往返都可能改变键序导致 -15006
  assert.equal(
    call.signData,
    '{"offerId":"offer-test","buyQuantity":1,"env":0,"currencyType":"CNY","productId":"vip_week","goodsPrice":990,"outTradeNo":"' +
      server.orderNo +
      '","attach":"' +
      server.orderNo +
      '"}',
  );
  assert.equal(call.mode, 'short_series_goods');
  assert.equal(call.paySig, 'sig-abc');
  assert.equal(call.signature, 'sig-def');
});

test('小程序7：基础库过低时不发起下单，直接提示升级', async () => {
  reset();
  const origin = global.wx.canIUse;
  global.wx.canIUse = () => false;
  global.wx.getSystemInfoSync = () => ({ SDKVersion: '1.9.0' });
  try {
    const res = await payApi.purchase('vip_week');
    assert.equal(res.ok, false);
    assert.equal(res.error.type, 'unsupported');
    assert.equal(server.orderRequests, 0);
  } finally {
    global.wx.canIUse = origin;
    global.wx.getSystemInfoSync = () => ({ SDKVersion: '2.30.0' });
  }
});

test('小程序8：服务端未配置支付时如实报错，不拉起支付', async () => {
  reset();
  server.createStatus = 503;
  server.createError = 'PAY_NOT_CONFIGURED';

  const res = await payApi.purchase('vip_week');
  assert.equal(res.ok, false);
  assert.equal(server.payCalls.length, 0, '下单失败不得拉起微信支付');
});

test('小程序9：支付成功但发货延迟 → 轮询未确认时给出「稍后到账」提示', async () => {
  reset();
  server.syncResults = [
    { order: { orderNo: server.orderNo, status: 'paid', grantState: 'pending' }, paymentState: 'paid', granted: false },
  ];

  const res = await payApi.pollUntilGranted(server.orderNo, 2, 1);
  assert.equal(res.ok, false);
  assert.equal(res.error.type, 'pending');
  assert.equal(server.syncCalls, 2);
});

test('小程序10：查单确认未支付时立即停止轮询（不空转）', async () => {
  reset();
  server.syncResults = [
    { order: { orderNo: server.orderNo, status: 'created' }, paymentState: 'unpaid', granted: false },
  ];
  const res = await payApi.pollUntilGranted(server.orderNo, 5, 1);
  assert.equal(res.ok, true);
  assert.equal(res.data.granted, false);
  assert.equal(server.syncCalls, 1, '未支付应一次即返回');
});

test('小程序11：微信支付返回失败码时映射为可读文案', async () => {
  reset();
  server.payBehavior = 'fail';
  server.payErrCode = -15013;
  const res = await payApi.purchase('vip_week');
  assert.equal(res.ok, false);
  assert.equal(res.error.code, -15013);
  assert.match(res.error.message, /价格/);
  assert.equal(server.syncCalls, 0);
});

test('小程序12：支付流程最多只创建一个订单（避免重复下单）', async () => {
  reset();
  await payApi.purchase('vip_year');
  assert.equal(server.orderRequests, 1);
  assert.equal(server.payCalls.length, 1);
});

test('小程序13：白名单账号展示内部体验入口（商品信息来自服务端，前端不硬编码）', async () => {
  reset();
  server.testProduct = { productId: 'vip_test_1d', name: '体验会员（测试）', priceFen: 100, priceText: '1', days: 1 };

  const status = await payApi.fetchMembershipStatus();
  assert.equal(status.ok, true);
  assert.equal(status.data.isTestBuyer, true);

  // 页面层映射（与 membership.js 的 loadMembership 一致）
  const data = status.data;
  const testProduct = data.isTestBuyer && data.testProduct
    ? {
        productId: data.testProduct.productId,
        name: data.testProduct.name,
        priceText: data.testProduct.priceText,
        daysText: '有效期 ' + data.testProduct.days + ' 天',
      }
    : null;
  assert.deepEqual(testProduct, {
    productId: 'vip_test_1d',
    name: '体验会员（测试）',
    priceText: '1',
    daysText: '有效期 1 天',
  });

  // 正式商品列表始终只有三档，体验商品不得混入
  const products = await payApi.fetchProducts();
  assert.equal(products.data.products.length, 3);
});

test('小程序14：普通账号不展示体验入口（服务端下发 null，页面不渲染）', async () => {
  reset();
  server.testProduct = null;

  const status = await payApi.fetchMembershipStatus();
  assert.equal(status.ok, true);
  assert.equal(status.data.isTestBuyer, false);
  assert.equal(status.data.testProduct, null);
});

test('小程序15：体验商品下单走 vip_test_1d，价格 1 元 / 1 天由服务端决定', async () => {
  reset();
  server.testProduct = { productId: 'vip_test_1d', name: '体验会员（测试）', priceFen: 100, priceText: '1', days: 1 };

  const res = await payApi.purchase('vip_test_1d');
  assert.equal(res.ok, true);
  assert.equal(server.orderRequests, 1);
  assert.equal(server.payCalls.length, 1);

  const signData = JSON.parse(server.payCalls[0].signData);
  assert.equal(signData.productId, 'vip_test_1d');
  assert.equal(signData.goodsPrice, 100);
  assert.equal(signData.env, 0);
});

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
