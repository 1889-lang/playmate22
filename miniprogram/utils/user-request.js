/**
 * 需要用户身份的请求封装
 *
 * 与 request.js 的分工：
 *   - request.js 只管 HTTP 与 401 静默重登
 *   - 本文件负责"先有登录态再发请求"，避免明知无 token 还发出注定 401 的请求
 *
 * 约定：
 *   - 游客浏览类接口不要用本封装（继续用 request 直接请求）
 *   - 登录失败如实返回 { ok:false, error }，绝不伪造成功
 *   - 服务端暂时未配置微信登录（503）时进入冷却期，避免每次进页面都重复失败
 */
const auth = require('./auth');
const { request } = require('./request');

/** 登录不可用（如后端未配置 AppSecret）时的冷却时长 */
const LOGIN_COOLDOWN_MS = 5 * 60 * 1000;

let loginBlockedUntil = 0;
let loginBlockedReason = '';

function isLoginBlocked() {
  return loginBlockedUntil > Date.now();
}

function blockLogin(error) {
  loginBlockedUntil = Date.now() + LOGIN_COOLDOWN_MS;
  loginBlockedReason = (error && error.message) || '登录服务暂不可用';
}

/** 仅测试使用：重置冷却状态 */
function __resetLoginCooldown() {
  loginBlockedUntil = 0;
  loginBlockedReason = '';
}

/**
 * 发送需要用户身份的请求
 * @param {object} options 同 request.js（path/method/data/header/retry）
 * @returns {Promise<{ok:boolean,data:any,error:object|null}>}
 */
function userRequest(options) {
  if (isLoginBlocked()) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'auth-unavailable', retryable: false, message: loginBlockedReason },
    });
  }

  // ensureLogin 内部会校验 token 是否存在与是否过期；有有效 token 时不产生任何网络请求
  const ready = auth.ensureLogin();

  return ready.then((loginRes) => {
    if (!loginRes || !loginRes.ok) {
      const error = (loginRes && loginRes.error) || {};
      // 配置类错误（后端未配置微信登录）不重试，进入冷却期
      if (error.statusCode === 503 || error.code === 'WECHAT_NOT_CONFIGURED' || error.code === 'WECHAT_CONFIG_INCOMPLETE') {
        blockLogin(error);
      }
      return {
        ok: false,
        data: null,
        error: {
          type: 'auth',
          statusCode: error.statusCode || 0,
          code: error.code || '',
          retryable: false,
          message: error.message || '登录失败，请稍后重试',
        },
      };
    }
    return request(Object.assign({}, options, { auth: true }));
  });
}

module.exports = {
  userRequest,
  isLoginBlocked,
  __resetLoginCooldown,
};
