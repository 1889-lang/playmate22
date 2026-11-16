/**
 * wx.request 的 Promise 封装
 *
 * 约定：
 *   - 永不 reject，异常统一转成 { ok:false, error }
 *   - 返回结构恒为 { ok, data, error }
 *   - 超时 8 秒，网络/超时/5xx 最多重试 1 次
 *   - 不打印任何请求头、令牌或响应原文
 */
const { BASE_URL, REQUEST_TIMEOUT } = require('../config/env');

const RETRYABLE_TYPES = ['network', 'timeout'];

/**
 * 读取当前用户 token。
 * 采用函数内 require 规避 auth.js ↔ request.js 的循环依赖。
 */
function currentToken() {
  try {
    const auth = require('./auth');
    return auth && auth.getToken ? auth.getToken() : '';
  } catch (e) {
    return '';
  }
}

/** 有 token 时自动携带 Authorization；无 token 时与旧行为完全一致 */
function buildHeader(options) {
  const header = Object.assign({ 'content-type': 'application/json' }, options.header || {});
  if (!header.Authorization) {
    const token = currentToken();
    if (token) header.Authorization = 'Bearer ' + token;
  }
  return header;
}

function classifyFail(err) {
  const msg = (err && err.errMsg) || 'request failed';
  if (/timeout/i.test(msg)) {
    return { type: 'timeout', message: '请求超时' };
  }
  return { type: 'network', message: '网络连接失败' };
}

/** 单次请求，永不抛错 */
function once(url, options) {
  return new Promise((resolve) => {
    wx.request({
      url: url,
      method: options.method || 'GET',
      data: options.data,
      header: buildHeader(options),
      timeout: REQUEST_TIMEOUT,
      success(res) {
        const status = res && res.statusCode;
        if (status >= 200 && status < 300) {
          resolve({ ok: true, data: res.data, error: null });
          return;
        }
        resolve({
          ok: false,
          data: null,
          error: {
            type: 'http',
            statusCode: status,
            retryable: status >= 500,
            message: 'HTTP ' + status,
            // 仅新增字段：保留后端返回的 { code, message } 供上层映射，data 仍为 null
            body: res.data && typeof res.data === 'object' ? res.data : null,
          },
        });
      },
      fail(err) {
        const info = classifyFail(err);
        resolve({
          ok: false,
          data: null,
          error: Object.assign({ retryable: true }, info),
        });
      },
    });
  });
}

function isRetryable(error) {
  if (!error) return false;
  if (RETRYABLE_TYPES.indexOf(error.type) >= 0) return true;
  return error.type === 'http' && error.retryable === true;
}

/**
 * 登录态失效处理：仅用于显式声明需要用户身份的请求（auth: true）。
 * 清掉本地 token → 静默重新登录一次 → 用新 token 重试一次；不再递归，杜绝死循环。
 * 重新登录失败时返回登录错误，不把 401 变成“游客可用”。
 */
function retryAfterRelogin(url, options, maxRetry) {
  const auth = require('./auth');
  auth.clearToken();
  return auth.ensureLogin({ force: true }).then((loginResult) => {
    if (!loginResult || !loginResult.ok) {
      return {
        ok: false,
        data: null,
        error: {
          type: 'auth',
          statusCode: 401,
          retryable: false,
          message: (loginResult && loginResult.error && loginResult.error.message) || '登录已失效，请重新登录',
        },
      };
    }
    return once(url, options).then((res) => {
      if (res.ok || maxRetry <= 0 || !isRetryable(res.error)) return res;
      return once(url, options);
    });
  });
}

/**
 * @param {object} options
 * @param {string} options.path        以 / 开头的接口路径
 * @param {string} [options.method]    默认 GET
 * @param {object} [options.data]      查询参数或请求体
 * @param {object} [options.header]
 * @param {number} [options.retry]     重试次数，默认 1
 * @param {boolean} [options.auth]     true=受保护请求，401 时清 token 静默重登并重试一次
 * @returns {Promise<{ok:boolean,data:any,error:object|null}>}
 */
function request(options) {
  const opts = options || {};
  if (!BASE_URL) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'disabled', retryable: false, message: '未启用网络请求' },
    });
  }

  const url = BASE_URL + opts.path;
  const maxRetry = typeof opts.retry === 'number' ? opts.retry : 1;

  return once(url, opts).then((res) => {
    if (res.ok) return res;

    // 只有明确需要用户身份的请求才触发重新登录，公开接口的 401 不做自动重试
    if (res.error && res.error.statusCode === 401 && opts.auth === true && !opts.__authRetried) {
      return retryAfterRelogin(url, Object.assign({}, opts, { __authRetried: true }), maxRetry);
    }

    if (maxRetry <= 0 || !isRetryable(res.error)) return res;
    return once(url, opts);
  });
}

module.exports = { request };
