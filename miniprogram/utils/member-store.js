/**
 * 会员到期时间本地缓存（按账号分区）
 *
 * 用途只有一个：区分「曾经开通过但已过期」与「从未开通」，
 * 绝不参与"当前是否是会员"的判断——那个只认服务端 /membership/status。
 *
 * 跨账号规则：
 *   · 旧版全局键 pm_member_expiry_at 没有归属，一律不读、不写、不删
 *     （否则新账号会继承上一个账号的"曾开通"状态）
 *   · 每个账号只读自己的分区，设备上换账号后自然回到 free
 */
const accountScope = require('./account-scope');

const MEMBER_EXPIRY_MAP_KEY = 'pm_member_expiry_by_scope';
/** 旧版全局键：仅作为历史记录保留，代码不读取 */
const LEGACY_MEMBER_EXPIRY_KEY = 'pm_member_expiry_at';

function normalizeExpiry(value) {
  if (!value) return '';
  if (typeof value !== 'string') return '';
  return Number.isNaN(Date.parse(value)) ? '' : value;
}

function readExpiryForScope(scopeKey) {
  const value = accountScope.readScoped(MEMBER_EXPIRY_MAP_KEY, scopeKey);
  return normalizeExpiry(value);
}

/** 当前账号的服务端到期时间（无记录返回空串） */
function readExpiry() {
  return readExpiryForScope(accountScope.getScope());
}

function writeExpiryForScope(scopeKey, value) {
  const normalized = normalizeExpiry(value);
  if (!normalized) return false;
  return accountScope.writeScoped(MEMBER_EXPIRY_MAP_KEY, scopeKey, normalized);
}

function writeExpiry(value) {
  return writeExpiryForScope(accountScope.getScope(), value);
}

function clearExpiryForScope(scopeKey) {
  return accountScope.removeScoped(MEMBER_EXPIRY_MAP_KEY, scopeKey || accountScope.getScope());
}

module.exports = {
  MEMBER_EXPIRY_MAP_KEY,
  LEGACY_MEMBER_EXPIRY_KEY,
  readExpiryForScope,
  readExpiry,
  writeExpiryForScope,
  writeExpiry,
  clearExpiryForScope,
};
