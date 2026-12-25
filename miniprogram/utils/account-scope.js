/**
 * 本地数据分区（账号作用域）的唯一出口
 *
 * 背景：旧版本把宝宝档案、会员到期时间、邀请码等存在全局键里，没有账号归属。
 * 同一台设备换账号后，新账号会读到上一个账号的数据，甚至把别人的数据上传。
 *
 * 身份来源（唯一）：
 *   utils/auth.getSession() —— 只认「有效 token + pm_user.id」
 *   · 未登录 / token 过期 / 拿不到 userId → guest 分区
 *   · 绝不读取 pm_active_uid：那是历史记录键，可能指向已退出/已切换的账号
 *
 * 分区键格式：'u:<userId>' 或 'guest'
 */
const auth = require('./auth');

const GUEST_SCOPE = 'guest';
/** 已知账号分区前缀，用于区分「游客」与「账号」 */
const USER_SCOPE_PREFIX = 'u:';

/**
 * 每次冷启动生成一个会话标识（仅存内存，不落盘）。
 * 用途：判断某条本地暂存（如邀请码）是不是「本次会话内产生的」，
 * 上一次会话遗留的内容一律不自动使用。
 */
let sessionId = '';

function getSessionId() {
  if (!sessionId) {
    sessionId = 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }
  return sessionId;
}

/** 仅测试使用：重置会话标识，模拟冷启动 */
function __resetSessionId() {
  sessionId = '';
}

/** 由 userId 计算分区键（纯函数） */
function toScope(userId) {
  const id = userId === undefined || userId === null ? '' : String(userId).trim();
  return id ? USER_SCOPE_PREFIX + id : GUEST_SCOPE;
}

/** 当前分区键：已登录取账号分区，否则 guest */
function getScope() {
  const session = auth.getSession();
  return toScope(session && session.loggedIn ? session.userId : '');
}

function isGuestScope(scopeKey) {
  return !scopeKey || scopeKey === GUEST_SCOPE;
}

function isUserScope(scopeKey) {
  return typeof scopeKey === 'string' && scopeKey.indexOf(USER_SCOPE_PREFIX) === 0;
}

/** 从分区键还原 userId（guest 返回空串） */
function scopeToUserId(scopeKey) {
  return isUserScope(scopeKey) ? scopeKey.slice(USER_SCOPE_PREFIX.length) : '';
}

/**
 * 判断「请求发起时的分区」与「响应到达时的分区」是否仍属于同一个人
 *
 * 允许的唯一变化：guest → u:<id>
 *   发起时还没登录，请求过程中 userRequest 完成自动登录，
 *   此时服务端返回的正是这个新登录账号的数据，可以接受（写入当前账号分区）。
 * 其他任何变化（A → B、A → guest）都视为换人，必须丢弃响应。
 */
function isSameOwner(beforeScope, afterScope) {
  if (beforeScope === afterScope) return true;
  return isGuestScope(beforeScope) && isUserScope(afterScope);
}

/** 读取分区映射（只读，不创建、不清理） */
function readScopedMap(storageKey) {
  try {
    const raw = wx.getStorageSync(storageKey);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    return {};
  }
}

function readScoped(storageKey, scopeKey) {
  const map = readScopedMap(storageKey);
  const key = scopeKey || getScope();
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

function writeScoped(storageKey, scopeKey, value) {
  const map = readScopedMap(storageKey);
  map[scopeKey || getScope()] = value;
  try {
    wx.setStorageSync(storageKey, map);
    return true;
  } catch (e) {
    return false;
  }
}

/** 只删除指定分区的键，其他账号的分区原样保留 */
function removeScoped(storageKey, scopeKey) {
  const key = scopeKey || getScope();
  const map = readScopedMap(storageKey);
  if (!Object.prototype.hasOwnProperty.call(map, key)) return false;
  delete map[key];
  try {
    wx.setStorageSync(storageKey, map);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = {
  GUEST_SCOPE,
  USER_SCOPE_PREFIX,
  getSessionId,
  __resetSessionId,
  toScope,
  getScope,
  isGuestScope,
  isUserScope,
  isSameOwner,
  scopeToUserId,
  readScopedMap,
  readScoped,
  writeScoped,
  removeScoped,
};
