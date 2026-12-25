/**
 * 邀请好友 API 封装（需用户身份，走 user-request：先登录再请求）
 *
 * 对应后端：
 *   GET  /api/public/invite/info      我的邀请码与汇总
 *   POST /api/public/invite/bind      新用户绑定邀请关系
 *   GET  /api/public/invite/progress  我邀请的好友与任务进度
 *
 * 约定：
 *   - 游客 / 登录不可用（503）时如实返回 { ok:false, error.type='auth' }，不伪装成功
 *   - 绑定邀请的判定全部在服务端（新人身份 / 唯一绑定 / 不能邀请自己）
 */
const { userRequest } = require('./user-request');

const API_PREFIX = '/api/public';

/**
 * 获取我的邀请信息（邀请码、汇总、本月剩余奖励次数）
 */
function fetchInviteInfo() {
  return userRequest({
    path: API_PREFIX + '/invite/info',
    method: 'GET',
    requireExistingLogin: true,
  }).then(function (res) {
    if (!res.ok) return res;
    const body = res.data || {};
    if (!body.inviteCode) {
      return { ok: false, data: null, error: { type: 'json', message: '邀请信息响应结构异常' } };
    }
    return { ok: true, data: body, error: null };
  });
}

/**
 * 绑定邀请关系（成功后服务端立即发放双方各 3 天会员，无打卡门槛）
 * @param {string} inviteCode 从分享链接带入的邀请码
 * 服务端错误码：
 *   SELF_INVITE          不能邀请自己
 *   ALREADY_BOUND        已绑定过邀请人（一个账号只能绑一次）
 *   INVITE_CODE_INVALID  邀请码不存在或已失效
 *   USER_DISABLED        账号已被禁用
 *   UNAUTHORIZED         用户不存在或已注销
 */
function bindInviteCode(inviteCode) {
  const code = String(inviteCode || '').trim();
  if (!code) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '缺少邀请码' },
    });
  }
  return userRequest({
    path: API_PREFIX + '/invite/bind',
    method: 'POST',
    data: { inviteCode: code },
    retry: 0,
    requireExistingLogin: true,
  }).then(function (res) {
    if (!res.ok) {
      const error = res.error || {};
      const bodyMessage = error.body && error.body.message;
      const bodyCode = error.body && error.body.code;
      return {
        ok: false,
        data: null,
        error: {
          type: error.type || 'http',
          statusCode: error.statusCode || 0,
          code: bodyCode || error.code || '',
          message: bodyMessage || error.message || '绑定失败，请稍后重试',
        },
      };
    }
    const body = res.data || {};
    return { ok: true, data: { invite: body.invite || null }, error: null };
  });
}

/**
 * 获取我邀请的好友与任务进度（含本月奖励次数）
 */
function fetchInviteProgress() {
  return userRequest({
    path: API_PREFIX + '/invite/progress',
    method: 'GET',
    requireExistingLogin: true,
  }).then(function (res) {
    if (!res.ok) return res;
    const body = res.data || {};
    if (!Array.isArray(body.items)) {
      return { ok: false, data: null, error: { type: 'json', message: '邀请进度响应结构异常' } };
    }
    return { ok: true, data: body, error: null };
  });
}

module.exports = {
  fetchInviteInfo,
  bindInviteCode,
  fetchInviteProgress,
};
