/**
 * 邀请链路协调器（2026-11-20 补齐）
 *
 * 目标链路：点击邀请链接 → 微信登录 → 自动绑定邀请关系 → 双方各得 3 天会员。
 *
 * 职责（只做客户端链路编排，不改变服务端 3 天奖励规则）：
 *   · 订阅 auth 的「真实登录成功」事件，取得令牌后立即尝试绑定暂存的邀请码
 *   · 统一防重：同一时刻只允许一个绑定请求在飞
 *   · 结果处理：仅服务端明确成功才标记已处理并提示；确定性失败不留码不误报；
 *     网络/登录类失败保留邀请码，等待下次登录或进入档案页重试
 *   · 普通用户主动搜索后首次登录：没有暂存邀请码 → 静默跳过，不发奖不提示
 *
 * 依赖方向：auth（事件）← invite-flow → invite-store / invite-api
 * auth 不 require 本模块，避免循环依赖；由 app.js 与 profile.js 加载本模块完成订阅。
 */
const auth = require('./auth');
const inviteStore = require('./invite-store');
const inviteApi = require('./invite-api');
// 邀请新用户首次登录后的宝宝档案引导状态（只记录状态，不参与绑定/奖励规则）
let inviteOnboarding = null;
try {
  inviteOnboarding = require('./invite-onboarding');
} catch (e) {
  inviteOnboarding = null;
}

/** 同一时刻只允许一个绑定请求；防止重复回调 / 重复触发 */
let binding = false;
/** 已订阅标记：避免 app.js 与 profile.js 重复加载时重复订阅 */
let subscribed = false;

/**
 * 邀请绑定成功订阅者（2026-11-20 新手引导补齐）
 *
 * 与 auth.onLoginSuccess 同模式：只广播「服务端已确认绑定成功」这一事实，
 * 不 require 任何页面模块，避免循环依赖。由宝宝档案页 onLoad 注册，
 * 用于在该账号确无档案时展示一次轻量引导。
 * 广播异常被吞掉，绝不影响绑定与奖励结果。
 */
const bindSuccessListeners = [];

function onInviteBound(listener) {
  if (typeof listener !== 'function') return function () {};
  bindSuccessListeners.push(listener);
  return function () {
    const i = bindSuccessListeners.indexOf(listener);
    if (i >= 0) bindSuccessListeners.splice(i, 1);
  };
}

function emitInviteBound(data) {
  bindSuccessListeners.slice().forEach(function (fn) {
    try {
      fn(data);
    } catch (e) {
      // 单个订阅者异常不影响其它订阅者与登录/绑定结果
    }
  });
}

/** 网络 / 登录不可用类错误：保留邀请码，允许下次重试 */
function isTransient(error) {
  const e = error || {};
  return (
    e.type === 'network' ||
    e.type === 'timeout' ||
    e.type === 'server' ||
    e.type === 'auth' ||
    e.type === 'auth-unavailable' ||
    e.type === 'wx-login' ||
    e.type === 'login'
  );
}

/** 确定性失败错误码：服务端已给出结论，标记已处理，不再重试、不宣称奖励成功 */
function isDeterministicFailure(error) {
  const code = (error && error.code) || '';
  return (
    code === 'ALREADY_BOUND' ||
    code === 'SELF_INVITE' ||
    code === 'NOT_NEW_USER' ||
    code === 'INVITE_CODE_INVALID' ||
    code === 'INVITE_WINDOW_CLOSED' ||
    code === 'USER_DISABLED' ||
    code === 'UNAUTHORIZED'
  );
}

/**
 * 尝试绑定暂存的邀请码（服务端最终判定新人身份与幂等）
 * @param {object} [options] onSuccess/onAlreadyBound 回调，供调用方刷新 UI
 * @returns {Promise<boolean>} 是否真正发起了绑定请求
 */
function tryAutoBind(options) {
  const opts = options || {};

  if (binding) return Promise.resolve(false); // 防重：已有请求在飞

  // 未登录不绑定：保留邀请码，等用户主动登录后由登录成功事件再次触发
  const session = auth.getSession();
  if (!session || !session.loggedIn) return Promise.resolve(false);

  const code = inviteStore.readBindableCode();
  if (!code) return Promise.resolve(false); // 无有效暂存码（普通用户登录）→ 静默跳过

  binding = true;
  return inviteApi.bindInviteCode(code).then(
    function (res) {
      binding = false;
      if (res && res.ok) {
        // 只有服务端明确成功才清除暂存码，避免失败后丢失、无法重试
        inviteStore.markProcessed(code);
        // 绑定成功 = 服务端已发奖完成（同请求）。仅在此处标记「待完善宝宝档案」，
        // 失败/确定性失败都不标记，绝不误报；标记失败也不影响绑定与奖励结果。
        if (inviteOnboarding && typeof inviteOnboarding.markPendingFromInvite === 'function') {
          try {
            inviteOnboarding.markPendingFromInvite();
          } catch (e) {}
        }
        if (typeof opts.onSuccess === 'function') opts.onSuccess(res.data);
        // 广播给页面（如宝宝档案页）展示新手引导，属于展示层副作用，不阻塞主流程
        emitInviteBound(res && res.data);
        wx.showToast({ title: '邀请成功！你和好友各获得3天会员', icon: 'success' });
        return true;
      }

      const error = (res && res.error) || {};
      if (isTransient(error)) {
        // 网络/登录类：保留邀请码，下次登录或进入档案页自动重试；不提示成功
        return false;
      }

      if (isDeterministicFailure(error)) {
        // 确定性失败：标记已处理，清除暂存码，不再重试
        inviteStore.markProcessed(code);
        if (error.code === 'ALREADY_BOUND') {
          // 已绑定过：如实说明，绝不宣称获得奖励
          wx.showToast({ title: '邀请关系已建立，无需重复绑定', icon: 'none' });
          if (typeof opts.onAlreadyBound === 'function') opts.onAlreadyBound(error);
        } else {
          wx.showToast({ title: error.message || '邀请码无效，未发放奖励', icon: 'none' });
        }
        return false;
      }

      // 其它未知失败：按临时失败处理，保留码
      return false;
    },
    function () {
      binding = false; // promise reject：保留邀请码，允许重试
      return false;
    },
  );
}

/**
 * 订阅登录成功事件：真实登录取得令牌后立即尝试自动绑定。
 * 幂等：重复调用只订阅一次。
 */
function subscribeLoginBinding() {
  if (subscribed) return;
  subscribed = true;
  auth.onLoginSuccess(function () {
    // 登录成功回调里不直接传 UI 回调（此时页面可能未就绪），档案页 onShow 会自行刷新
    tryAutoBind();
  });
}

/** 仅测试使用：重置订阅/防重状态，模拟冷启动 */
function __resetForTest() {
  binding = false;
  subscribed = false;
  bindSuccessListeners.length = 0;
}

subscribeLoginBinding();

module.exports = {
  tryAutoBind,
  subscribeLoginBinding,
  onInviteBound,
  isTransient,
  isDeterministicFailure,
  __resetForTest,
};
