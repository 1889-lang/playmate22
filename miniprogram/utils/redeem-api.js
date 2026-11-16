/**
 * 兑换码 API 封装
 *
 * 对应后端：
 *   POST /api/public/redeem  兑换一个会员时长码（需登录）
 *
 * 约定：
 *   - 兑换码输入不做本地校验截断，原样交给服务端规范化（服务端负责格式/状态/幂等）
 *   - 成功返回 { days, beforeExpireAt, afterExpireAt }，调用方据此刷新会员状态
 *   - 失败（码不存在/已用/停用/登录失效）如实透出服务端文案，绝不伪造成功
 */
const { userRequest } = require('./user-request');

const API_PREFIX = '/api/public';

/** 服务端错误码 → 用户可读文案（不改业务规则，仅把服务端语义透出） */
const ERROR_TEXT = {
  VALIDATION_ERROR: '兑换码格式不正确，请核对后重新输入',
  REDEEM_CODE_INVALID: '兑换码格式不正确，请核对后重新输入（示例：PM-XXXX-XXXX-XXXX）',
  REDEEM_CODE_NOT_FOUND: '兑换码不存在，请核对后重试',
  REDEEM_CODE_USED: '该兑换码已被使用',
  REDEEM_CODE_DISABLED: '该兑换码已停用，请联系客服',
  UNAUTHORIZED: '登录已过期，请重新进入页面后再试'
};

/**
 * 把 HTTP 层错误还原成业务提示。
 * request.js 的 error.message 只是 'HTTP 400'，真正的语义在 error.body.{code,message}。
 */
function describeHttpError(error) {
  const body = (error && error.body) || {};
  const code = body.code || (error && error.code) || '';
  const serverMessage = body.message || '';
  const message = ERROR_TEXT[code] || serverMessage || '兑换失败，请稍后重试';
  return { type: 'business', statusCode: error && error.statusCode, code, message };
}

/** 兑换一个码（需登录） */
function redeem(code) {
  const value = String(code || '').trim();
  if (!value) {
    return Promise.resolve({
      ok: false,
      error: { type: 'input', message: '请输入兑换码' },
    });
  }
  return userRequest({
    path: API_PREFIX + '/redeem',
    method: 'POST',
    data: { code: value },
    retry: 0,
  }).then(function (res) {
    if (!res.ok) {
      const error = res.error || {};
      if (error.type === 'http') {
        return { ok: false, data: null, error: describeHttpError(error) };
      }
      return res;
    }
    const body = res.data || {};
    if (typeof body.days !== 'number' || body.days <= 0 || !body.afterExpireAt) {
      return { ok: false, data: null, error: { type: 'json', message: '兑换返回数据异常' } };
    }
    return {
      ok: true,
      data: {
        days: body.days,
        beforeExpireAt: body.beforeExpireAt || null,
        afterExpireAt: body.afterExpireAt,
      },
      error: null,
    };
  });
}

module.exports = { redeem };
