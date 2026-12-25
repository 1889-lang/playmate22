/**
 * 宝宝档案本地存储（按账号分区）
 *
 * 存储结构：
 *   baby_profile_by_scope = {
 *     "u:<userId>": { name, currentMonths, updatedAt },
 *     "guest":      { name, currentMonths, updatedAt }
 *   }
 *
 * 旧版全局键 baby_profile 没有账号归属：
 *   · 任何页面都不允许把它当成"当前账号的档案"直接使用
 *   · 只有用户明确确认归属后，才能调用 adoptLegacy() 迁移姓名与月龄
 *   · 迁移时只补当前分区缺失的字段，绝不覆盖用户新填的内容
 *   · 旧键原样保留，不删除（可能还属于其他账号）
 */
const accountScope = require('./account-scope');

const PROFILE_MAP_KEY = 'baby_profile_by_scope';
/** 旧版全局档案键：只读、不写、不删，等待用户确认归属 */
const LEGACY_PROFILE_KEY = 'baby_profile';

const MAX_NAME_LENGTH = 32;
const MIN_MONTHS = 0;
const MAX_MONTHS = 36;

function normalizeName(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, MAX_NAME_LENGTH);
}

/** 月龄只接受 0-36 的整数，其余一律视为未知（不猜、不换算） */
function normalizeMonths(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const int = Math.round(num);
  if (int < MIN_MONTHS || int > MAX_MONTHS) return null;
  return int;
}

function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = normalizeName(raw.name);
  const currentMonths = normalizeMonths(raw.currentMonths);
  if (!name && currentMonths === null) return null;
  return {
    name: name,
    currentMonths: currentMonths,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
  };
}

/** 读取指定分区的档案（不读 legacy、不跨分区回退） */
function readProfileForScope(scopeKey) {
  return normalizeProfile(accountScope.readScoped(PROFILE_MAP_KEY, scopeKey));
}

/** 当前登录身份对应分区的档案 */
function getProfile() {
  return readProfileForScope(accountScope.getScope());
}

/**
 * 写入指定分区的档案（字段级合并）
 *   - 只传 name 时保留原月龄；只传 months 时保留原姓名
 *   - 月龄不会被其他分区的值补齐（跨账号月龄绝不串用）
 * @returns {object|null} 合并后的档案
 */
function saveProfileForScope(scopeKey, patch) {
  const target = scopeKey || accountScope.getScope();
  const prev = readProfileForScope(target) || { name: '', currentMonths: null };
  const src = patch || {};
  const next = {
    name: Object.prototype.hasOwnProperty.call(src, 'name') ? normalizeName(src.name) : prev.name,
    currentMonths: Object.prototype.hasOwnProperty.call(src, 'currentMonths')
      ? normalizeMonths(src.currentMonths)
      : prev.currentMonths,
    updatedAt: Date.now(),
  };
  accountScope.writeScoped(PROFILE_MAP_KEY, target, next);
  return normalizeProfile(next);
}

function saveProfile(patch) {
  return saveProfileForScope(accountScope.getScope(), patch);
}

/** 只清空指定分区（登出/重置时不得波及其他账号） */
function clearProfileForScope(scopeKey) {
  return accountScope.removeScoped(PROFILE_MAP_KEY, scopeKey || accountScope.getScope());
}

function clearProfile() {
  return clearProfileForScope(accountScope.getScope());
}

/** 旧版全局档案（未确认归属，只用于"是否可迁移"判断） */
function readLegacyProfile() {
  try {
    return normalizeProfile(wx.getStorageSync(LEGACY_PROFILE_KEY));
  } catch (e) {
    return null;
  }
}

/**
 * 当前分区的候选档案（供后续"确认归属"交互使用，本期不上 UI）
 *   needsLegacyConfirm=true 表示：设备上存在旧档案，但当前账号尚无档案，
 *   必须由用户明确确认归属后才能迁移，绝不自动继承。
 */
function getCandidate() {
  const profile = getProfile();
  const legacy = readLegacyProfile();
  return {
    profile: profile,
    legacyProfile: legacy,
    needsLegacyConfirm: !profile && !!legacy,
  };
}

/**
 * 迁移旧版档案到当前分区（必须显式确认）
 *
 * @param {{confirmed: boolean, serverHasProfile?: boolean, scopeKey?: string}} options
 * @returns {{ok:boolean, profile:object|null, reason:string}}
 */
function adoptLegacy(options) {
  const opts = options || {};
  if (opts.confirmed !== true) {
    // 用户未确认归属：无论服务端有没有档案，都不得自动继承
    return { ok: false, profile: null, reason: 'not-confirmed' };
  }
  if (opts.serverHasProfile === true) {
    // 服务端已有当前账号的档案：旧月龄可能属于别人，必须由用户再次确认才迁移
    return { ok: false, profile: null, reason: 'server-profile-exists' };
  }

  const legacy = readLegacyProfile();
  if (!legacy) return { ok: false, profile: null, reason: 'no-legacy' };

  const target = opts.scopeKey || accountScope.getScope();
  const current = readProfileForScope(target);
  const merged = {
    name: current && current.name ? current.name : legacy.name,
    currentMonths:
      current && current.currentMonths !== null ? current.currentMonths : legacy.currentMonths,
  };
  const saved = saveProfileForScope(target, merged);
  return { ok: true, profile: saved, reason: '' };
}

module.exports = {
  PROFILE_MAP_KEY,
  LEGACY_PROFILE_KEY,
  normalizeMonths,
  readProfileForScope,
  getProfile,
  saveProfileForScope,
  saveProfile,
  clearProfileForScope,
  clearProfile,
  readLegacyProfile,
  getCandidate,
  adoptLegacy,
};
