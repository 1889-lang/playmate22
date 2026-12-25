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

/**
 * 登录成功订阅者（2026-11-20 邀请链路补齐）
 *
 * 用途：邀请绑定需要在「首次微信登录取得令牌后」立即自动执行。
 * 这里只做事件广播，不 require 任何 invite 模块，避免循环依赖
 * （invite-api → user-request → auth）。由 app.js / profile.js 加载
 * utils/invite-flow.js 完成订阅注册。
 *
 * 仅在真实发生 wx.login → 换 token 成功（非缓存命中）时广播，
 * 确保「普通用户主动搜索后首次登录」若没有暂存邀请码也不会误触发绑定。
 */
const loginSuccessListeners = [];

function onLoginSuccess(listener) {
  if (typeof listener !== 'function') return function () {};
  loginSuccessListeners.push(listener);
  return function () {
    const i = loginSuccessListeners.indexOf(listener);
    if (i >= 0) loginSuccessListeners.splice(i, 1);
  };
}

function emitLoginSuccess(loginResult) {
  // 复制一份再遍历，避免订阅者在回调里增删订阅导致遍历异常；单个订阅者异常不影响其它
  loginSuccessListeners.slice().forEach(function (fn) {
    try {
      fn(loginResult);
    } catch (e) {
      // 订阅者内部已自行兜底，这里再兜一层，绝不让回调异常影响登录结果
    }
  });
}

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

/**
 * 当前登录身份（本地可判定部分，账号数据分区的唯一依据）
 *
 * 规则：
 *   - 只认 pm_token（未过期）+ pm_user.id 两者同时成立
 *   - token 缺失 / 已过期 / 拿不到 userId → loggedIn=false，调用方必须按游客处理
 *   - 绝不使用 pm_active_uid 这类历史键作为身份凭据：
 *     它可能指向已退出或已切换的账号，只能作为历史记录保留，不能代表当前登录人
 *
 * @returns {{loggedIn: boolean, userId: string, reason: string}}
 */
function getSession() {
  const token = getToken();
  if (!token) return { loggedIn: false, userId: '', reason: 'no-token' };
  if (isExpired(token)) return { loggedIn: false, userId: '', reason: 'expired' };
  const user = getUser();
  const rawId = user && (user.id || user.userId);
  const userId = rawId === undefined || rawId === null ? '' : String(rawId).trim();
  if (!userId) return { loggedIn: false, userId: '', reason: 'no-user' };
  return { loggedIn: true, userId: userId, reason: '' };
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
  }).then((result) => {
    // 真实登录成功（非缓存命中）才广播：供邀请链路在取得令牌后立即尝试自动绑定。
    // 广播是同步的、异常被吞掉，不改变登录结果。
    if (result && result.ok) emitLoginSuccess(result);
    return result;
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
  onLoginSuccess,
  getToken,
  getUser,
  getSession,
  clearToken,
  TOKEN_KEY,
  USER_KEY,
};
