/**
 * 打卡落库的统一入口（本地 + 服务端）
 *
 * 三条链路（写本地缓存 → 上传服务端）本来就可能各自成功/失败，但用户不需要
 * 了解这套内部结构，所以对外只保留三句话：
 *   正在保存 → 「保存中…」/ 完整成功 → 「保存成功！」/ 失败 → 「保存失败，请重试」
 *
 * 内部仍严格区分两个状态，供调用方决定是否自动关闭弹层：
 *   local : ok | fail
 *   cloud : synced | failed | skipped（游客 / 接口未启用 / 登录不可用）
 *
 * 云端写入范围由 cloud-consent 授权决定：
 *   - 已授权云端保存：上传完整足迹（含心情/封面/展示时长等体验字段）
 *   - 未授权：仅上传邀请核验必需字段（凭证/日期/活动/时长秒数/幂等键），
 *     不上传完整足迹体验字段；邀请奖励链路完全不受影响
 *
 * 关键约束：本地写成功但服务端失败仍是失败（local=ok / cloud=failed），
 * 调用方必须按失败处理，不得因为本地缓存写成功就当成完整保存成功。
 * cloud=skipped 属于「本来就不该尝试」，不算失败。
 */
const { saveFootprint } = require('./storage');
const recordsApi = require('./records-api');
const auth = require('./auth');
const cloudConsent = require('./cloud-consent');

/** 面向用户的全部播报文案：只描述结果，不暴露本地缓存/服务端等技术实现 */
const MESSAGES = {
  saving: '保存中…',
  success: '保存成功！',
  fail: '保存失败，请重试',
};

function toast(title, icon) {
  try {
    wx.showToast({ title: title, icon: icon || 'none', duration: 2000 });
  } catch (e) {}
}

/** 云端失败里属于「本来就不该尝试」的类型：游客、登录服务不可用、接口未启用 */
function isSkipError(error) {
  const type = error && error.type;
  return type === 'auth' || type === 'auth-unavailable' || type === 'disabled';
}

/**
 * 落库一条足迹
 * @param {object} record 已经补好 coverImage / mood 的最终记录
 * @param {object} [options]
 * @param {boolean} [options.silent] true 时不弹任何提示（调用方自行播报）
 * @returns {Promise<{local:'ok'|'fail', cloud:'synced'|'failed'|'skipped'|'none'}>}
 */
function commitFootprint(record, options) {
  const opts = options || {};
  const done = function (result) {
    return result;
  };

  const localOk = saveFootprint(record);
  if (!localOk) {
    if (!opts.silent) toast(MESSAGES.fail);
    return Promise.resolve(done({ local: 'fail', cloud: 'none' }));
  }

  // 游客 / 登录态不可识别：本地记录照常可用（saveFootprint 会标记 guest 归属），
  // 服务端这一步直接跳过，不制造失败提示；之后也不会被别的账号自动上传
  const session = auth.getSession();
  if (!session || !session.loggedIn) {
    if (!opts.silent) toast(MESSAGES.success, 'success');
    return Promise.resolve(done({ local: 'ok', cloud: 'skipped' }));
  }

  if (!opts.silent) {
    try {
      wx.showLoading({ title: MESSAGES.saving, mask: true });
    } catch (e) {}
  }

  // 云端保存须有独立授权：未授权时仅上传邀请核验必需字段（不含心情/封面/展示时长），
  // 既不把完整成长足迹上传服务器，也不破坏活动凭证消费与邀请进度核验。
  const verifyOnly = cloudConsent.isCloudSaveEnabled() !== true;
  return recordsApi.createRecord(record, { verifyOnly: verifyOnly }).then(function (res) {
    if (!opts.silent) {
      try { wx.hideLoading(); } catch (e) {}
    }

    if (res && res.ok) {
      if (!opts.silent) toast(MESSAGES.success, 'success');
      return done({ local: 'ok', cloud: 'synced' });
    }

    const error = (res && res.error) || {};
    if (isSkipError(error)) {
      if (!opts.silent) toast(MESSAGES.success, 'success');
      return done({ local: 'ok', cloud: 'skipped' });
    }

    // 本地写成功但服务端没写成功 = 整条记录没存完整，按失败播报
    if (!opts.silent) toast(MESSAGES.fail);
    return done({ local: 'ok', cloud: 'failed' });
  });
}

module.exports = {
  commitFootprint,
  MESSAGES,
  isSkipError,
};
