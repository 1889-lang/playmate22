/**
 * AI 小报 P2 客户端：只发送活动 ID 与家长主动填写的观察。
 * 授权状态以服务端返回为准；本模块不保存授权布尔值，不包含任何 API Key。
 */
var request = require('./request');
var auth = require('./auth');

var POLICY_VERSION = '2026-12-03-ai-report-v1';
var ALLOWED_SOURCES = { mock: true, bailian: true, 'openai-compatible': true };

function activeFrom(data) {
  return !!(data && data.consent && data.consent.active === true && data.policyVersion === POLICY_VERSION);
}

function getConsent() {
  if (!auth.getSession().loggedIn) return Promise.resolve({ ok: false, active: false, reason: 'guest' });
  return request({ path: '/ai-report/consent', method: 'GET', retry: 0, auth: true }).then(function (res) {
    return { ok: res.ok === true, active: activeFrom(res.data), data: res.data, error: res.error };
  });
}

function grantConsent() {
  return request({
    path: '/ai-report/consent', method: 'PUT', retry: 0, auth: true,
    data: { policyVersion: POLICY_VERSION, guardianConfirmed: true }
  }).then(function (res) {
    return { ok: res.ok === true && activeFrom(res.data), active: activeFrom(res.data), error: res.error };
  });
}

function revokeConsent() {
  return request({ path: '/ai-report/consent/revoke', method: 'POST', retry: 0, auth: true }).then(function (res) {
    return { ok: res.ok === true && res.data && res.data.consent && res.data.consent.active === false, error: res.error };
  });
}

function generate(activityId, observation) {
  if (!activityId) return Promise.resolve({ ok: false, error: { message: '缺少有效活动记录' } });
  var data = { activityId: activityId };
  var text = String(observation || '').trim();
  if (text) data.observation = text.slice(0, 200);
  return request({ path: '/ai-report/generate', method: 'POST', retry: 0, auth: true, data: data }).then(function (res) {
    var note = res.ok && res.data && ALLOWED_SOURCES[res.data.source] && typeof res.data.growthNote === 'string'
      ? res.data.growthNote.trim() : '';
    return {
      ok: res.ok === true && note.length >= 8 && note.length <= 120,
      growthNote: note,
      source: res.ok && res.data ? res.data.source : '',
      error: res.error
    };
  });
}

module.exports = { POLICY_VERSION: POLICY_VERSION, getConsent: getConsent, grantConsent: grantConsent, revokeConsent: revokeConsent, generate: generate };
