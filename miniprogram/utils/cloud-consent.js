/**
 * 云端保存授权状态（按账号分区，默认关闭）
 *
 * 产品规则（2026-11-18 定稿）：
 *   - 微信登录 ≠ 同意云端保存；购买会员 ≠ 同意云端保存。
 *   - 完整成长足迹上传必须有用户独立、明确的授权（默认关闭）。
 *   - 未授权时，已登录用户打卡仍会提交「邀请核验所需的最少数据」，
 *     但不含心情 / 封面 / 展示时长等完整足迹体验字段。
 *   - 儿童个人信息（宝宝月龄/昵称）上传需额外的监护人单独同意。
 *   - 授权可撤回；撤回后停止后续非必要的完整足迹上传。
 *   - 授权状态按账号分区：游客 / 不同账号之间互不影响。
 */
const accountScope = require('./account-scope');

const CONSENT_KEY = 'cloud_save_consent_by_scope';

/**
 * 授权记录结构：
 * {
 *   enabled: boolean,            是否授权完整足迹云端保存
 *   childGuardianAgreed: boolean, 是否已取得监护人单独同意（儿童信息处理前提）
 *   updatedAt: number
 * }
 */
function normalize(value) {
  if (!value || typeof value !== 'object') {
    return { enabled: false, childGuardianAgreed: false, updatedAt: 0 };
  }
  return {
    enabled: value.enabled === true,
    childGuardianAgreed: value.childGuardianAgreed === true,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
  };
}

/** 读取指定分区的授权（缺省=未授权） */
function readForScope(scopeKey) {
  return normalize(accountScope.readScoped(CONSENT_KEY, scopeKey || accountScope.getScope()));
}

/** 当前身份分区的授权 */
function getConsent() {
  return readForScope(accountScope.getScope());
}

/** 是否已授权完整足迹云端保存（且满足儿童监护人单独同意） */
function isCloudSaveEnabled() {
  const c = getConsent();
  return c.enabled === true && c.childGuardianAgreed === true;
}

/**
 * 授予授权：必须同时完成「云端保存告知同意」与「儿童监护人单独同意」两个独立步骤。
 * @param {{scopeKey?:string}} options
 */
function grant(options) {
  const opts = options || {};
  const target = opts.scopeKey || accountScope.getScope();
  if (accountScope.isGuestScope(target)) {
    // 游客态不接受云端授权（没有账号归属，无从保存）
    return { ok: false, reason: 'guest', consent: readForScope(target) };
  }
  const next = {
    enabled: true,
    childGuardianAgreed: true,
    updatedAt: Date.now(),
  };
  accountScope.writeScoped(CONSENT_KEY, target, next);
  return { ok: true, consent: normalize(next) };
}

/** 撤回授权：保留记录但关闭开关，停止后续完整足迹上传 */
function revoke(options) {
  const opts = options || {};
  const target = opts.scopeKey || accountScope.getScope();
  const next = {
    enabled: false,
    childGuardianAgreed: false,
    updatedAt: Date.now(),
  };
  accountScope.writeScoped(CONSENT_KEY, target, next);
  return { ok: true, consent: normalize(next) };
}

/** 只清除指定分区的授权（登出/切换账号时不得波及其他账号） */
function clearForScope(scopeKey) {
  return accountScope.removeScoped(CONSENT_KEY, scopeKey || accountScope.getScope());
}

module.exports = {
  CONSENT_KEY,
  getConsent,
  readForScope,
  isCloudSaveEnabled,
  grant,
  revoke,
  clearForScope,
};
