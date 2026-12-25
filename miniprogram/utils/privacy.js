/**
 * 微信隐私授权同步工具（2026-11-18 提审前最小整改）
 *
 * 背景：
 *  - 小程序基础库 2.32.3 起，微信要求「在已记录用户同意《小程序用户隐私保护指引》后」
 *    才可调用隐私接口（本项目涉及 wx.chooseMedia、wx.saveImageToPhotosAlbum）。
 *  - 微信官方流程（开发指南·二）推荐：调用隐私接口前用 wx.getPrivacySetting 主动查询
 *    needAuthorization；若需授权，展示提示，并在界面放置
 *    <button open-type="agreePrivacyAuthorization"> 同步用户同意状态；
 *    用户同意的回调之后再调用隐私接口。
 *  - 展示官方隐私指引用 wx.openPrivacyContract（打开公众平台配置的隐私保护指引）。
 *
 * 设计原则（严格遵守本次任务边界）：
 *  - 只做「同步状态 + 展示指引 + 能力检测」，不收集任何新增个人信息；
 *  - 不触碰登录、会员购买、支付、邀请奖励、宝宝档案 / 成长足迹云端保存；
 *  - 基础库不支持 / 接口异常时一律返回「无需本地弹窗」，让原隐私接口按微信官方
 *    弹窗兜底逻辑执行，绝不因本工具的异常阻断用户原有操作；
 *  - 兼容测试桩：wx 上方法缺失时走降级分支，不抛异常。
 */

/** 缓存能力检测结果，避免每次调用重复判断 */
let _supportedCache = null;

/**
 * 当前基础库是否支持隐私授权接口。
 * 判定：wx.getPrivacySetting 与 wx.openPrivacyContract 均为函数才算支持。
 */
function isSupported() {
  if (_supportedCache !== null) return _supportedCache;
  try {
    const wxObj = (typeof wx !== 'undefined') ? wx : {};
    _supportedCache = typeof wxObj.getPrivacySetting === 'function'
      && typeof wxObj.openPrivacyContract === 'function';
  } catch (e) {
    _supportedCache = false;
  }
  return _supportedCache;
}

/**
 * 主动查询微信侧隐私授权同步状态。
 *
 * @returns {Promise<{ needAuthorization: boolean, privacyContractName: string }>}
 *   needAuthorization=true 表示用户尚未同步同意，需先展示提示并经
 *   agreePrivacyAuthorization 按钮同步；false / 不支持 / 异常 表示可直接调用隐私接口。
 */
function getPrivacySetting() {
  return new Promise((resolve) => {
    const fallback = { needAuthorization: false, privacyContractName: '', _degraded: true };
    if (!isSupported()) {
      resolve(fallback);
      return;
    }
    try {
      wx.getPrivacySetting({
        success(res) {
          resolve({
            needAuthorization: !!(res && res.needAuthorization),
            privacyContractName: (res && res.privacyContractName) || '',
            _degraded: false
          });
        },
        fail() { resolve(fallback); },
        complete() {}
      });
    } catch (e) {
      resolve(fallback);
    }
  });
}

/**
 * 打开公众平台配置的《小程序用户隐私保护指引》。
 * 仅做转发，失败静默——用户点「查看隐私政策」失败不应影响任何主流程。
 */
function openPrivacyContract() {
  if (!isSupported()) return;
  try {
    wx.openPrivacyContract({ success() {}, fail() {}, complete() {} });
  } catch (e) {
    // 静默：指引打开失败不阻断用户操作
  }
}

module.exports = {
  isSupported,
  getPrivacySetting,
  openPrivacyContract
};
