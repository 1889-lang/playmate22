const accountScope = require('./account-scope');

const FOOTPRINTS_STORAGE_KEY = 'companion_footprints';

/**
 * 足迹归属标记（ownerKey）
 *   - 'u:<userId>'：该条足迹产生于这个账号登录态（唯一允许上传的归属）
 *   - 'guest'     ：游客期产生，属于本机，但归属未确认到任何账号
 *   - 缺失        ：修复前留下的旧记录，归属未知
 * 归属只增不改：已经带上归属的记录，不会被后来登录的账号改写。
 */
function stampOwner(record, scopeKey) {
  if (!record || typeof record !== 'object') return record;
  if (record.ownerKey) return record;
  return Object.assign({}, record, { ownerKey: scopeKey });
}

/** 读取全部本地足迹（含所有分区；仅供维护/诊断，展示请用 getFootprintsForScope） */
function getAllFootprints() {
  try {
    const list = wx.getStorageSync(FOOTPRINTS_STORAGE_KEY);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

/**
 * 当前分区可见的足迹
 *
 * 可见 = 明确属于本分区，或归属未知（旧记录，保留展示但绝不上传）。
 * 明确属于其他账号的记录既不上传也不展示，但一条都不删除。
 */
function getFootprintsForScope(scopeKey) {
  const scope = scopeKey || accountScope.getScope();
  return getAllFootprints().filter(function (item) {
    if (!item) return false;
    if (!item.ownerKey) return true;
    return String(item.ownerKey) === String(scope);
  });
}


function getFootprintsByDate(dateStr) {
  // 派生查询同样只覆盖当前分区，避免把其他账号的同日记录带出来
  return getFootprintsForScope().filter(item => item.date === dateStr);
}

function getMarkedDates() {
  const list = getFootprintsForScope();
  return Array.from(new Set(list.map(item => item.date)));
}

/** 写入一条足迹；返回 true 表示已真正写入本地缓存（调用方据此决定提示文案） */
function saveFootprint(record) {
  if (!record || !record.id) return false;
  try {
    const list = getAllFootprints();
    // 幂等：同一条记录重复关闭不会产生重复足迹
    if (list.some(item => item && item.id === record.id)) return true;
    // 落库时立即记录归属：之后换账号也不会把这条记录当成新账号的数据上传
    const owned = stampOwner(record, accountScope.getScope());
    list.unshift(owned);
    wx.setStorageSync(FOOTPRINTS_STORAGE_KEY, list);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 把服务器记录合并进本地缓存（本地仍是离线可用的兜底，不删除本地独有记录）
 *   - 同一 id（服务器 legacyId）以服务器字段为准，保留本地独有字段
 *   - 保留本地尚未上传的记录（例如游客期间产生的足迹）
 *   - 服务器返回的记录属于当前账号：补上归属标记，避免之后被别的账号上传
 *   - scopeKey：请求发起时的分区；响应回来时账号可能已变化，必须按发起时的归属落库
 *   - 按时间倒序写回
 */
function mergeServerFootprints(serverRecords, scopeKey) {
  if (!Array.isArray(serverRecords) || serverRecords.length === 0) return getAllFootprints();

  const scope = scopeKey || accountScope.getScope();

  let localList = [];
  try {
    const raw = wx.getStorageSync(FOOTPRINTS_STORAGE_KEY);
    localList = Array.isArray(raw) ? raw : [];
  } catch (e) {
    localList = [];
  }

  const map = {};
  const order = [];
  localList.forEach(function (item) {
    if (!item || !item.id) return;
    const key = String(item.id);
    if (!map[key]) order.push(key);
    map[key] = item;
  });

  serverRecords.forEach(function (item) {
    if (!item || !item.id) return;
    const key = String(item.id);
    const existed = map[key] || null;
    if (!map[key]) order.push(key);
    const merged = Object.assign({}, existed || {}, item);
    // 归属只补不改：本地已带归属的保持原样，缺失时按当前账号补
    if (!merged.ownerKey && !accountScope.isGuestScope(scope)) merged.ownerKey = scope;
    if (!merged.syncOwner && !accountScope.isGuestScope(scope)) merged.syncOwner = scope;
    map[key] = merged;
  });

  const merged = order
    .map(function (key) { return map[key]; })
    .sort(function (a, b) { return (b.timestamp || 0) - (a.timestamp || 0); });

  try {
    wx.setStorageSync(FOOTPRINTS_STORAGE_KEY, merged);
  } catch (e) {}

  return merged;
}

/**
 * 标记本地足迹已同步到云端
 *
 *   - syncOwner：同步它的账号分区（'u:<userId>'），uploadLocalFootprints 据此判断
 *     「已经被别的账号传过」并跳过，避免换账号后重复上传别人的数据
 *   - syncedAt：同步时间，仅用于排查；幂等键仍然是本地 id（= 服务器 legacyId）
 */
function markFootprintsSynced(ids, ownerScope) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const wanted = {};
  ids.forEach(function (id) {
    if (id) wanted[String(id)] = true;
  });

  try {
    const list = getAllFootprints();
    let changed = false;
    const next = list.map(function (item) {
      if (!item || !wanted[String(item.id)]) return item;
      changed = true;
      return Object.assign({}, item, {
        syncOwner: ownerScope ? String(ownerScope) : '',
        syncedAt: Date.now()
      });
    });
    if (changed) wx.setStorageSync(FOOTPRINTS_STORAGE_KEY, next);
  } catch (e) {
    // 标记失败不影响数据本身，下次同步仍会按 legacyId 幂等去重
  }
}

module.exports = {
  FOOTPRINTS_STORAGE_KEY,
  getAllFootprints,
  getFootprintsForScope,
  getFootprintsByDate,
  getMarkedDates,
  saveFootprint,
  mergeServerFootprints,
  markFootprintsSynced
};

// 兼容别名导出
module.exports.saveFootprintRecord = function(record) {
  return module.exports.saveFootprint(record);
};
