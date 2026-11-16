/**
 * 打卡落库的统一入口（本地 + 云端）
 *
 * 真机上的老问题：点「保存」弹「保存成功 🎉」，退出弹层又弹「云端同步失败」，
 * 两句话互相打脸。根因是「相册保存」「本地落库」「云端上传」三件事被混在
 * 一个 success 文案里，而它们本来就可能各自成功/失败。
 *
 * 这里的约定：
 *   - 三个状态严格分开、逐条播报，永不同时出现互相否定的提示
 *       local  : ok | fail
 *       cloud  : synced | failed | skipped（游客 / 接口未启用 / 登录不可用）
 *   - 本地成功是「已存入成长足迹」，云端失败只说「本机已保存，云端未同步」，
 *     绝不否定本地已经保存的事实
 *   - 云端请求期间用 loading 占位，避免 toast 相互覆盖
 */
const { saveFootprint } = require('./storage');
const recordsApi = require('./records-api');
const auth = require('./auth');

const MESSAGES = {
  localFail: '本地保存失败，请重试',
  localOnly: '已存入成长足迹',
  syncing: '正在同步云端…',
  synced: '已存入成长足迹并同步云端',
  cloudFailed: '已存本机，云端未同步',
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
    if (!opts.silent) toast(MESSAGES.localFail);
    return Promise.resolve(done({ local: 'fail', cloud: 'none' }));
  }

  // 游客：本地记录照常可用，云端同步直接跳过，不制造失败提示
  if (!auth.getToken()) {
    if (!opts.silent) toast(MESSAGES.localOnly, 'success');
    return Promise.resolve(done({ local: 'ok', cloud: 'skipped' }));
  }

  if (!opts.silent) {
    try {
      wx.showLoading({ title: MESSAGES.syncing, mask: true });
    } catch (e) {}
  }

  return recordsApi.createRecord(record).then(function (res) {
    if (!opts.silent) {
      try { wx.hideLoading(); } catch (e) {}
    }

    if (res && res.ok) {
      if (!opts.silent) toast(MESSAGES.synced, 'success');
      return done({ local: 'ok', cloud: 'synced' });
    }

    const error = (res && res.error) || {};
    if (isSkipError(error)) {
      if (!opts.silent) toast(MESSAGES.localOnly, 'success');
      return done({ local: 'ok', cloud: 'skipped' });
    }

    if (!opts.silent) toast(MESSAGES.cloudFailed);
    return done({ local: 'ok', cloud: 'failed' });
  });
}

module.exports = {
  commitFootprint,
  MESSAGES,
  isSkipError,
};
