const FOOTPRINTS_STORAGE_KEY = 'companion_footprints';

/**
 * 读取全部本地足迹
 *
 * 空存储时一律返回空数组，不再注入任何演示数据：
 * 新用户首次打开成长足迹应为空，只有真实完成活动后才会出现记录。
 */
function getAllFootprints() {
  try {
    const list = wx.getStorageSync(FOOTPRINTS_STORAGE_KEY);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

function getFootprintsByDate(dateStr) {
  const list = getAllFootprints();
  return list.filter(item => item.date === dateStr);
}

function getMarkedDates() {
  const list = getAllFootprints();
  return Array.from(new Set(list.map(item => item.date)));
}

/** 写入一条足迹；返回 true 表示已真正写入本地缓存（调用方据此决定提示文案） */
function saveFootprint(record) {
  if (!record || !record.id) return false;
  try {
    const list = getAllFootprints();
    // 幂等：同一条记录重复关闭不会产生重复足迹
    if (list.some(item => item && item.id === record.id)) return true;
    list.unshift(record);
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
 *   - 按时间倒序写回
 */
function mergeServerFootprints(serverRecords) {
  if (!Array.isArray(serverRecords) || serverRecords.length === 0) return getAllFootprints();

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
    if (!map[key]) order.push(key);
    map[key] = Object.assign({}, map[key] || {}, item);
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
 * 标记本地足迹已同步到云端（P2）
 *
 *   - syncOwner：记录是被哪个账号同步的，避免换账号登录后把上一个账号的私有数据传上去
 *   - syncedAt：同步时间，仅用于排查；幂等键仍然是本地 id（= 服务器 legacyId）
 */
function markFootprintsSynced(ids, ownerKey) {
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
        syncOwner: ownerKey ? String(ownerKey) : '',
        syncedAt: Date.now()
      });
    });
    if (changed) wx.setStorageSync(FOOTPRINTS_STORAGE_KEY, next);
  } catch (e) {
    // 标记失败不影响数据本身，下次同步仍会按 legacyId 幂等去重
  }
}

module.exports = {
  getAllFootprints,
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
