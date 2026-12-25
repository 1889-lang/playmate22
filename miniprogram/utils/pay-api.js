/**
 * 会员支付 API 封装（微信虚拟支付 · 道具直购）
 *
 * 对应后端：
 *   GET  /api/public/membership/products  商品与权益说明（公开）
 *   GET  /api/public/membership/status    我的会员状态（需登录）
 *   POST /api/public/orders               创建订单并取支付参数（需登录）
 *   GET  /api/public/orders/:orderNo      主动查单并同步权益（需登录）
 *
 * 约定：
 *   - 价格、会员天数、订单金额全部由服务端决定，前端只传 productId
 *   - signData 必须原样传给 wx.requestVirtualPayment，禁止 JSON.parse 后再 stringify
 *     （键序变化会导致 paySig 校验失败，报 -15006）
 *   - 支付成功只是"客户端看到成功"，会员权益以服务端查询结果为准，
 *     所以支付回调后必须轮询 /orders/:orderNo 直到 granted=true 或超时
 *   - 取消/失败不修改任何本地状态，也不上报"已支付"
 */
const { request } = require('./request');
const { userRequest } = require('./user-request');

const API_PREFIX = '/api/public';
/** 支付成功后轮询查单的最大次数与间隔（覆盖微信侧小时级延迟的极端情况由后端补偿兜底） */
const POLL_TIMES = 6;
const POLL_INTERVAL = 1500;

/** 支付错误码 → 用户可读文案（官方错误码表，只映射常见的几个） */
const PAY_ERROR_TEXT = {
  '-1': '支付失败，请稍后重试',
  '-2': '已取消支付',
  '-4': '支付被风控拦截，请稍后重试或更换支付方式',
  '-15002': '订单号重复，请重新下单',
  '-15005': '登录状态已失效，请重新进入页面',
  '-15006': '支付签名校验失败，请升级到最新版本小程序',
  '-15007': '登录状态已过期，请重新进入页面',
  '-15010': '商品尚未发布，暂不可购买',
  '-15011': '当前环境不支持该支付方式',
  '-15013': '商品价格已变更，请重新进入页面',
  '-15014': '商品发布尚未生效，请稍后再试',
  '-15017': '商家收款功能受限，暂不可支付',
  '-15021': '操作过于频繁，请稍后再试',
};

/** 当前基础库是否支持虚拟支付 */
function isPaySupported() {
  try {
    if (typeof wx === 'undefined' || typeof wx.requestVirtualPayment !== 'function') return false;
    if (typeof wx.canIUse === 'function' && wx.canIUse('requestVirtualPayment')) return true;
    const info = wx.getSystemInfoSync ? wx.getSystemInfoSync() : null;
    const version = (info && info.SDKVersion) || '0.0.0';
    const parts = version.split('.').map(function (n) {
      return parseInt(n, 10) || 0;
    });
    if (parts[0] > 2) return true;
    if (parts[0] === 2 && parts[1] > 19) return true;
    return parts[0] === 2 && parts[1] === 19 && (parts[2] || 0) >= 2;
  } catch (e) {
    return false;
  }
}

/** 商品与权益说明（公开接口，游客可看价格） */
function fetchProducts() {
  return request({ path: API_PREFIX + '/membership/products', method: 'GET', retry: 0 }).then(function (res) {
    if (!res.ok) return res;
    const body = res.data || {};
    if (!Array.isArray(body.products)) {
      return { ok: false, data: null, error: { type: 'json', message: '商品数据格式异常' } };
    }
    return { ok: true, data: body, error: null };
  });
}

/** 我的会员状态（需登录） */
function fetchMembershipStatus() {
  // 会员状态只用于展示：游客态直接短路，绝不为了展示而静默登录。
  // 购买成功后的状态刷新发生在已登录链路中，不受影响。
  return userRequest({ path: API_PREFIX + '/membership/status', method: 'GET', requireExistingLogin: true }).then(function (res) {
    if (!res.ok) return res;
    const body = res.data || {};
    // 内部体验商品：服务端只对白名单账号返回，未授权一律为 null，前端不渲染入口
    const testProduct = body.testProduct || null;
    return {
      ok: true,
      data: {
        hasMembership: body.hasMembership === true,
        expiresAt: body.expiresAt || null,
        remainingDays: body.remainingDays || 0,
        isTestBuyer: body.isTestBuyer === true && !!testProduct,
        testProduct: testProduct
          ? {
              productId: testProduct.productId,
              name: testProduct.name,
              priceFen: testProduct.priceFen,
              priceText: testProduct.priceText,
              days: testProduct.days,
            }
          : null,
      },
      error: null,
    };
  });
}

/** 创建订单（服务端定价 + 返回支付参数） */
function createOrder(productId, code) {
  return userRequest({
    path: API_PREFIX + '/orders',
    method: 'POST',
    data: { productId: productId, code: code },
    retry: 0,
  }).then(function (res) {
    if (!res.ok) return res;
    const body = res.data || {};
    if (!body.order || !body.pay || !body.pay.signData) {
      return { ok: false, data: null, error: { type: 'json', message: '下单返回数据异常' } };
    }
    return { ok: true, data: body, error: null };
  });
}

/** 主动查单并同步权益 */
function syncOrder(orderNo) {
  return userRequest({ path: API_PREFIX + '/orders/' + encodeURIComponent(orderNo), method: 'GET', retry: 0 });
}

/** wx.login 取一次性 code（支付签名需要服务端用它换 session_key） */
function loginCode() {
  return new Promise(function (resolve) {
    if (typeof wx === 'undefined' || typeof wx.login !== 'function') {
      resolve({ ok: false, error: { type: 'unsupported', message: '当前环境不支持微信登录' } });
      return;
    }
    wx.login({
      success: function (res) {
        if (res && res.code) resolve({ ok: true, code: res.code });
        else resolve({ ok: false, error: { type: 'login', message: '微信登录失败，请重试' } });
      },
      fail: function () {
        resolve({ ok: false, error: { type: 'login', message: '微信登录失败，请重试' } });
      },
    });
  });
}

/** 拉起虚拟支付（signData 原样透传） */
function requestVirtualPayment(pay) {
  return new Promise(function (resolve) {
    wx.requestVirtualPayment({
      signData: pay.signData,
      paySig: pay.paySig,
      signature: pay.signature,
      mode: pay.mode || 'short_series_goods',
      success: function () {
        resolve({ ok: true, cancelled: false });
      },
      fail: function (err) {
        const errCode = err && err.errCode;
        const key = String(errCode);
        const cancelled = errCode === -2;
        resolve({
          ok: false,
          cancelled: cancelled,
          error: {
            type: 'pay',
            code: errCode,
            message: PAY_ERROR_TEXT[key] || (err && err.errMsg) || '支付失败，请稍后重试',
          },
        });
      },
    });
  });
}

/** 支付后轮询查单：直到服务端确认已发货或次数用尽 */
function pollUntilGranted(orderNo, times, interval) {
  const max = typeof times === 'number' ? times : POLL_TIMES;
  const gap = typeof interval === 'number' ? interval : POLL_INTERVAL;
  let attempt = 0;

  function next() {
    attempt += 1;
    return syncOrder(orderNo).then(function (res) {
      if (res.ok && res.data && (res.data.granted || res.data.order)) {
        const data = res.data;
        if (data.granted) return { ok: true, data: data, error: null };
        // 已确认未支付/已关闭：不再空转
        if (data.paymentState === 'unpaid' || data.paymentState === 'closed') {
          return { ok: true, data: data, error: null };
        }
      }
      if (attempt >= max) {
        // 已支付但还没发放成功：服务端有补偿任务，前端提示稍后刷新即可
        return {
          ok: false,
          data: res.data || null,
          error: { type: 'pending', message: '支付结果确认中，会员将在稍后自动到账' },
        };
      }
      return new Promise(function (resolve) {
        setTimeout(function () {
          resolve(next());
        }, gap);
      });
    });
  }

  return next();
}

/**
 * 完整购买流程：取 code → 下单 → 拉起支付 → 轮询权益
 * @param {string} productId 商品 ID（vip_week / vip_month / vip_year）
 * @returns {Promise<{ok:boolean, data?:object, error?:object, cancelled?:boolean}>}
 */
function purchase(productId) {
  if (!isPaySupported()) {
    return Promise.resolve({
      ok: false,
      error: { type: 'unsupported', message: '当前微信版本过低，请升级微信后再试' },
    });
  }

  return loginCode()
    .then(function (login) {
      if (!login.ok) return { ok: false, error: login.error };
      return createOrder(productId, login.code);
    })
    .then(function (orderRes) {
      if (!orderRes || !orderRes.ok) return orderRes;
      const orderNo = orderRes.data.order.orderNo;
      return requestVirtualPayment(orderRes.data.pay).then(function (payRes) {
        if (!payRes.ok) {
          return { ok: false, cancelled: payRes.cancelled, error: payRes.error };
        }
        return pollUntilGranted(orderNo);
      });
    });
}

module.exports = {
  isPaySupported,
  fetchProducts,
  fetchMembershipStatus,
  createOrder,
  syncOrder,
  purchase,
  pollUntilGranted,
  PAY_ERROR_TEXT,
};
