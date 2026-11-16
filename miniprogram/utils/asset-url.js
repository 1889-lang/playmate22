/**
 * 静态资源 URL 解析（D10 方案 A：大图外置）
 *
 * 约定：
 *  - 数据层（本地 data/*.js 与服务器 DB）统一保存 '/assets/...' 相对路径
 *  - 展示前经本函数解析：已外置的大图拼 ASSET_BASE_URL 成绝对 URL，
 *    未外置的小文件（如 gh_qrcode.png）保持原相对路径继续走本地包
 *  - 已经是绝对 URL 的值原样返回，避免二次拼接
 *  - 其余路径（如用户拍照的 wxfile://tmp 临时文件）一律原样返回
 */
const { ASSET_BASE_URL } = require('../config/env');

function resolveAssetUrl(path) {
  if (!path || typeof path !== 'string') return '';
  if (path.indexOf('https://') === 0 || path.indexOf('http://') === 0) return path;
  if (path.indexOf('/assets/activities/') === 0) return ASSET_BASE_URL + path;
  if (path.indexOf('/assets/images/') === 0 && path.indexOf('gh_qrcode') < 0) {
    return ASSET_BASE_URL + path;
  }
  return path;
}

module.exports = { resolveAssetUrl };
