/**
 * 小程序登录态管理（按需登录，不主动登录）
 *
 * 约定：
 *   - 只在需要用户身份时调用 ensureLogin()，游客浏览免费内容不受影响
 *   - token 存 Storage（pm_token），最小用户信息存 pm_user
 *   - 并发调用只发起一次 wx.login / 一次登录请求
 *   - 登录失败如实返回 { ok:false, error }，绝不伪造成功
 *   - 不保存、不打印 session_key（该值只在后端使用，前端根本拿不到）
 *   - 不在任何日志中输出 token 明文
 */
const { request } = require('./request');

const TOKEN_KEY = 'pm_token';
const USER_KEY = 'pm_user';
const LOGIN_PATH = '/api/public/auth/login';
/** token 过期前 30 秒即视为已失效，避免临界点请求被打回 */
const EXPIRY_SKEW_MS = 30 * 1000;

/** 正在进行的登录流程（并发复用） */
let pendingLogin = null;

function getToken() {
  try {
    const token = wx.getStorageSync(TOKEN_KEY);
    return typeof token === 'string' ? token : '';
  } catch (e) {
    return '';
  }
}

function getUser() {
  try {
    const user = wx.getStorageSync(USER_KEY);
    return user && typeof user === 'object' ? user : null;
  } catch (e) {
    return null;
  }
}

function saveSession(token, user) {
  try {
    wx.setStorageSync(TOKEN_KEY, token);
    wx.setStorageSync(USER_KEY, user || null);
  } catch (e) {
    // Storage 写入失败不阻断本次登录结果，下次会重新登录
  }
}

function clearToken() {
  try {
    wx.removeStorageSync(TOKEN_KEY);
    wx.removeStorageSync(USER_KEY);
  } catch (e) {
    // 忽略
  }
}

/** 解析 JWT 的 exp（仅用于本地提前判断，不作安全依据） */
function decodeExp(token) {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return 0;
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const bytes = new Uint8Array(wx.base64ToArrayBuffer(b64));
    let json = '';
    for (let i = 0; i < bytes.length; i += 1) json += String.fromCharCode(bytes[i]);
    const payload = JSON.parse(json);
    return typeof payload.exp === 'number' ? payload.exp : 0;
  } catch (e) {
    return 0;
  }
}

/** 已过期返回 true；解析不出 exp 时按“仍可用”处理，交给服务端判定 */
function isExpired(token) {
  const exp = decodeExp(token);
  if (!exp) return false;
  return exp * 1000 - EXPIRY_SKEW_MS <= Date.now();
}

/** wx.login 拿 code（永不 reject） */
function fetchWxCode() {
  return new Promise((resolve) => {
    wx.login({
      success(res) {
        if (res && res.code) {
          resolve({ ok: true, code: res.code });
          return;
        }
        resolve({ ok: false, error: { type: 'wx-login', message: '微信登录未返回 code' } });
      },
      fail() {
        resolve({ ok: false, error: { type: 'wx-login', message: '微信登录失败，请重试' } });
      },
    });
  });
}

function mapLoginError(res) {
  const err = (res && res.error) || {};
  const body = err.body || (res && res.data) || {};
  let message = body.message || '登录失败，请重试';
  if (err.type === 'disabled') message = '登录服务未启用';
  else if (err.type === 'timeout') message = '登录超时，请检查网络';
  else if (err.type === 'network') message = '网络连接失败';
  else if (err.statusCode === 503) message = body.message || '登录服务暂不可用';
  return {
    type: 'login',
    statusCode: err.statusCode || 0,
    code: body.code || '',
    message: message,
  };
}

/** 用 code 换 token（只调用一次，不自动重试，避免 code 被重复消费） */
function loginByCode(code) {
  return request({
    path: LOGIN_PATH,
    method: 'POST',
    data: { code: code },
    retry: 0,
  }).then((res) => {
    if (!res.ok) {
      return { ok: false, token: '', user: null, error: mapLoginError(res) };
    }
    const body = res.data || {};
    if (!body.token) {
      return {
        ok: false,
        token: '',
        user: null,
        error: { type: 'login', statusCode: 0, code: '', message: '登录返回数据异常' },
      };
    }
    const user = body.user || null;
    saveSession(body.token, user);
    return { ok: true, token: body.token, user: user, error: null };
  });
}

function startLogin() {
  return fetchWxCode().then((codeRes) => {
    if (!codeRes.ok) return { ok: false, token: '', user: null, error: codeRes.error };
    return loginByCode(codeRes.code);
  });
}

/**
 * 确保已登录
 * @param {{force?: boolean}} [options] force=true 时忽略本地 token 强制重新登录
 * @returns {Promise<{ok:boolean, token:string, user:object|null, error:object|null}>}
 */
function ensureLogin(options) {
  const force = !!(options && options.force);

  if (force) {
    clearToken();
  } else {
    const token = getToken();
    if (token && !isExpired(token)) {
      return Promise.resolve({ ok: true, token: token, user: getUser(), error: null, cached: true });
    }
  }

  if (pendingLogin) return pendingLogin;

  pendingLogin = startLogin().then(
    (result) => {
      pendingLogin = null;
      return result;
    },
    () => {
      // 兜底：任何未预料的异常都不能让 pendingLogin 卡死后续登录
      pendingLogin = null;
      return {
        ok: false,
        token: '',
        user: null,
        error: { type: 'login', statusCode: 0, code: '', message: '登录失败，请重试' },
      };
    },
  );

  return pendingLogin;
}

module.exports = {
  ensureLogin,
  getToken,
  getUser,
  clearToken,
  TOKEN_KEY,
  USER_KEY,
};
