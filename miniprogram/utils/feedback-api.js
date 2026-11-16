/**
 * 用户反馈数据访问层
 *
 * 后端接口（backend/src/routes/public/feedback.ts）：
 *   POST /api/public/feedback
 *        body { type?: 'bug'|'content'|'suggestion'|'other', content }
 *        → { feedback: { id, type, status, createdAt } }
 *   登录用户自动关联 userId；游客也可提交（服务器 userId 为空）
 *
 * 后台读取沿用现有 GET /api/admin/feedback，本层不实现后台能力。
 */
const { API_PREFIX } = require('../config/env');
const { request } = require('./request');

const MAX_CONTENT_LENGTH = 1000;
const VALID_TYPES = ['bug', 'content', 'suggestion', 'other'];

/** 把底层错误映射成用户能看懂的提示（不改变 ok:false 的事实） */
function mapError(error) {
  const err = error || {};
  const body = err.body || {};
  let message = '提交失败，请稍后重试';

  if (err.type === 'network') message = '网络连接失败，请检查网络后重试';
  else if (err.type === 'timeout') message = '提交超时，请稍后重试';
  else if (err.type === 'disabled') message = '当前环境未启用反馈服务';
  else if (err.statusCode === 400) message = body.message || '反馈内容不符合要求';
  else if (err.statusCode === 401) message = '登录状态已失效，请重新登录后提交';
  else if (err.statusCode === 403) message = body.message || '当前账号无法提交反馈';
  else if (err.statusCode === 503) message = body.message || '反馈服务暂不可用，请稍后重试';
  else if (err.statusCode >= 500) message = '服务器繁忙，请稍后重试';

  return {
    type: err.type || 'http',
    statusCode: err.statusCode || 0,
    code: body.code || '',
    message: message,
  };
}

/**
 * 提交反馈
 * @param {{type?:string, content:string}} input
 */
function submitFeedback(input) {
  const data = input || {};
  const content = String(data.content || '').trim();
  if (!content) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '请先填写反馈内容' },
    });
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '反馈内容请控制在 ' + MAX_CONTENT_LENGTH + ' 字以内' },
    });
  }

  const type = VALID_TYPES.indexOf(data.type) >= 0 ? data.type : 'other';

  // 不强制登录：有 token 会自动带上，服务器据此关联 userId
  return request({
    path: API_PREFIX + '/feedback',
    method: 'POST',
    data: { type: type, content: content },
    retry: 0,
  }).then(function (res) {
    if (!res.ok) {
      return { ok: false, data: null, error: mapError(res.error) };
    }
    const body = res.data || {};
    return { ok: true, data: { feedback: body.feedback || null }, error: null };
  });
}

module.exports = {
  submitFeedback,
  MAX_CONTENT_LENGTH,
};
