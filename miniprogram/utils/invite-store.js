/**
 * 邀请码本地暂存（按账号分区 + 会话校验）
 *
 * 风险：旧实现用全局 pm_invite_code / pm_invite_done_code，
 * 同一设备换账号后，新账号会自动绑定上一个账号遗留的邀请码。
 *
 * 规则：
 *   · 暂存时记录「暂存分区 + 本次会话标识 + 时间」
 *   · 只有本次会话内暂存的邀请码才允许自动绑定；上一次会话遗留的一律不绑定
 *   · 同一会话内从一个账号切到另一个账号，之前账号的暂存码不得被新账号使用
 *   · 已处理码按分区记录，A 处理过的码不影响 B
 *   · 旧版全局键 pm_invite_code / pm_invite_done_code 只保留为历史，不读、不写、不删
 */
const accountScope = require('./account-scope');

const PENDING_MAP_KEY = 'pm_invite_code_by_scope';
const DONE_MAP_KEY = 'pm_invite_done_code_by_scope';
const LEGACY_PENDING_KEY = 'pm_invite_code';
const LEGACY_DONE_KEY = 'pm_invite_done_code';

const CODE_PATTERN = /^[0-9A-Z]{4,16}$/;

/**
 * 暂存邀请码的自动绑定时效窗口（2026-11-20 邀请链路补齐）。
 *
 * 背景：旧实现用「内存 sessionId」判断是不是本次会话暂存的码，
 * 小程序冷启动后 sessionId 重新生成，导致「点链接→登录过程中重启→登录后
 * 自动绑定」这条合法链路被误杀（邀请码虽然还在 Storage 里，却读不出来）。
 *
 * 新口径：改用「时效窗口 + 账号归属」替代 sessionId 硬拦截——
 *   · 24 小时内暂存的码仍可自动绑定（覆盖登录过程中重启 / 网络失败后重试）；
 *   · 超时的一律不自动使用（历史遗留、上次会话残留）；
 *   · 账号归属校验仍保留：user 分区暂存的码只能本人绑定，杜绝换账号串码；
 *   · 最终幂等与新人判定始终由服务端负责，客户端只做「是否尝试」的收敛。
 */
const INVITE_CODE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function normalizeCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  return CODE_PATTERN.test(code) ? code : '';
}

function readDoneForScope(scopeKey) {
  const entry = accountScope.readScoped(DONE_MAP_KEY, scopeKey);
  if (typeof entry === 'string') return entry; // 容错：极早期版本可能存了字符串
  return entry && entry.code ? String(entry.code) : '';
}

/**
 * 暂存邀请码（先到先得）
 * @param {string} rawCode
 * @returns {boolean} 是否写入
 */
function stageCode(rawCode) {
  const code = normalizeCode(rawCode);
  if (!code) return false;

  const scope = accountScope.getScope();
  if (readDoneForScope(scope) === code) return false; // 本账号已处理过同一个码
  if (accountScope.readScoped(PENDING_MAP_KEY, scope)) return false; // 已有待绑定码，不覆盖

  return accountScope.writeScoped(PENDING_MAP_KEY, scope, {
    code: code,
    stagedScope: scope,
    sessionId: accountScope.getSessionId(),
    stagedAt: Date.now(),
  });
}

/**
 * 读取当前可自动绑定的邀请码
 *
 * 判定顺序（2026-11-20 邀请链路补齐）：
 *   1) 游客态不发起绑定（未登录不发奖）
 *   2) 先读当前账号分区，再读游客分区（点链接时未登录、随后登录）
 *   3) 账号归属校验：user 分区暂存的码只能本人使用（换账号不串码）
 *   4) 时效校验：只在暂存后 24 小时内自动绑定；
 *      覆盖「登录过程中小程序重启」与「网络失败后续重试」，超时遗留码不用
 *   5) sessionId 不再作为硬拦截（它仅存内存、冷启动必变，会误杀重启场景），
 *      保留字段仅作历史诊断；最终幂等与身份判定以服务端为准
 *
 * @returns {string} 不可绑定时返回空串（调用方静默跳过，不删除任何历史数据）
 */
function readBindableCode() {
  const current = accountScope.getScope();
  if (accountScope.isGuestScope(current)) return '';

  let entry = accountScope.readScoped(PENDING_MAP_KEY, current);
  // 游客期暂存、随后登录：允许到账号分区继续绑定（跨冷启动亦可，靠时效窗口收敛）
  if (!entry) entry = accountScope.readScoped(PENDING_MAP_KEY, accountScope.GUEST_SCOPE);
  if (!entry || !entry.code) return '';

  // 账号归属校验：之前账号暂存的码不属于当前账号，杜绝换账号串码
  if (accountScope.isUserScope(entry.stagedScope) && entry.stagedScope !== current) return '';

  // 时效校验：过期遗留码不自动使用；stagedAt 缺失（异常数据）按过期处理
  const stagedAt = Number(entry.stagedAt);
  if (!Number.isFinite(stagedAt) || stagedAt <= 0) return '';
  if (Date.now() - stagedAt > INVITE_CODE_MAX_AGE_MS) return '';

  return normalizeCode(entry.code);
}

/** 标记邀请码已处理（成功或确定性失败）：只影响当前账号分区 */
function markProcessed(code) {
  const normalized = normalizeCode(code);
  if (!normalized) return false;
  const current = accountScope.getScope();
  accountScope.writeScoped(DONE_MAP_KEY, current, { code: normalized, at: Date.now() });
  accountScope.removeScoped(PENDING_MAP_KEY, current);
  if (accountScope.isUserScope(current)) {
    // 清掉本会话游客期的暂存，避免同一码在下次登录时被重复尝试
    const guestEntry = accountScope.readScoped(PENDING_MAP_KEY, accountScope.GUEST_SCOPE);
    if (guestEntry && normalizeCode(guestEntry.code) === normalized) {
      accountScope.removeScoped(PENDING_MAP_KEY, accountScope.GUEST_SCOPE);
    }
  }
  return true;
}

module.exports = {
  PENDING_MAP_KEY,
  DONE_MAP_KEY,
  LEGACY_PENDING_KEY,
  LEGACY_DONE_KEY,
  INVITE_CODE_MAX_AGE_MS,
  normalizeCode,
  stageCode,
  readBindableCode,
  readDoneForScope,
  markProcessed,
};
