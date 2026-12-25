/**
 * 小报家长观察草稿的本地存储（P1）
 *
 * 边界（对应 P1 实施命令 二-3）：
 *   - 独立存储 key：pm_report_draft_v1，绝不写 companion_footprints；
 *   - 按现有账号分区规则隔离：一级 key = accountScope.getScope()（'u:<id>' 或 'guest'），
 *     与 utils/storage.js 的 ownerKey / profile-store 的 PROFILE_MAP_KEY 同一套分区语义；
 *   - 只在本机保存文字，不上传服务端，不写回原始足迹记录；
 *   - 照片不进本模块（照片只在页面内存中保留临时路径，不持久化、不上传）；
 *   - 账号切换 / 退出登录后，getScope() 变化 → 读到的是另一个分区，天然不串用。
 *
 * 存储结构：
 *   pm_report_draft_v1 = {
 *     'u:123': { 'footprint_1700000000000': { observation: '……', at: 1700000000000 } },
 *     'guest': { ... }
 *   }
 */

var DRAFT_KEY = 'pm_report_draft_v1';
var accountScope = require('./account-scope');

/** 读取整张分区表（只读，不创建、不清理） */
function readDraftMap() {
  try {
    var raw = wx.getStorageSync(DRAFT_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    return {};
  }
}

/** 当前分区（页面用它比较账号是否变化） */
function getCurrentScope() {
  return accountScope.getScope();
}

/**
 * 读取某条足迹的观察原文。
 * @param {string} fid 足迹记录 id
 * @param {string} [scopeKey] 显式分区；不传时一律取当前分区（页面必须不传）
 */
function getObservation(fid, scopeKey) {
  if (!fid) return '';
  var scope = scopeKey || getCurrentScope();
  var map = readDraftMap();
  var bucket = map[scope];
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return '';
  var entry = bucket[String(fid)];
  return entry && typeof entry.observation === 'string' ? entry.observation : '';
}

/**
 * 保存 / 清空某条足迹的观察（空串表示删除该条草稿）。
 * 只写当前分区，其他账号分区原样保留。
 * @returns {boolean} 是否写入成功（存储失败时由调用方提示一次，不影响生成）
 */
function saveObservation(fid, text, scopeKey) {
  if (!fid) return false;
  var scope = scopeKey || getCurrentScope();
  var map = readDraftMap();
  var bucket = map[scope] && typeof map[scope] === 'object' && !Array.isArray(map[scope])
    ? map[scope]
    : {};
  var value = text === undefined || text === null ? '' : String(text);
  var key = String(fid);

  if (value) {
    bucket[key] = { observation: value, at: Date.now() };
  } else {
    delete bucket[key];
  }
  map[scope] = bucket;

  try {
    wx.setStorageSync(DRAFT_KEY, map);
    return true;
  } catch (e) {
    return false;
  }
}

/** 显式清空一条草稿（等价于写入空串） */
function clearObservation(fid, scopeKey) {
  return saveObservation(fid, '', scopeKey);
}

module.exports = {
  DRAFT_KEY: DRAFT_KEY,
  getCurrentScope: getCurrentScope,
  getObservation: getObservation,
  saveObservation: saveObservation,
  clearObservation: clearObservation
};
