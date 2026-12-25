/**
 * 邀请新用户首次登录后的「宝宝档案引导」状态（纯本地、按账号分区）
 *
 * 目标（2026-11-20）：
 *   仅对「通过邀请链接进入 → 首次微信登录 → 邀请关系绑定成功」的新用户，
 *   在其尚无宝宝档案时，展示一次轻量引导。保存或跳过后不再重复。
 *
 * 设计约束：
 *   · 不新增后端接口、不新增数据库字段、不做数据迁移；只用一个本地 Storage 键
 *   · 状态按账号分区（u:<userId>），换账号互不干扰；游客态一律不标记
 *   · 无模块级可变状态：微信冷启动后模块重新加载，行为完全由持久化状态决定，
 *     不会因页面重建 / 登录恢复 / Tab 切换而重复弹出
 *   · 引导不阻塞登录、邀请绑定或奖励发放：本模块只记录状态，不发请求、不弹 UI
 *   · 档案判断完全复用 profileStore.getProfile()：只读当前账号分区，
 *     不读旧版全局档案、不把游客本地档案自动迁移或合并
 */
const auth = require('./auth');
const accountScope = require('./account-scope');

/** 持久化状态键：{ "u:<userId>": { pending:boolean, status:'done'|'skipped'|'' } } */
const GUIDE_STATE_KEY = 'invite_baby_guide_state_by_scope';

let profileStore = null;
try {
  profileStore = require('./profile-store');
} catch (e) {
  profileStore = null;
}

function readState() {
  const raw = accountScope.readScoped(GUIDE_STATE_KEY, accountScope.getScope());
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function writeState(state) {
  return accountScope.writeScoped(GUIDE_STATE_KEY, accountScope.getScope(), state || {});
}

function isLoggedUser() {
  const session = auth.getSession();
  return !!(session && session.loggedIn);
}

/** 当前账号分区是否已有档案（复用现有判断，绝不自行猜测或迁移） */
function hasProfile() {
  if (!profileStore || typeof profileStore.getProfile !== 'function') return false;
  return !!profileStore.getProfile();
}

function isSettled(state) {
  return !!(state && (state.status === 'done' || state.status === 'skipped'));
}

/**
 * 邀请绑定成功后标记「待引导」。
 * 条件：已登录账号 + 当前分区无档案 + 未 done/skipped。幂等，重复调用不改动状态。
 * @returns {boolean} 是否成功标记（或此前已标记）
 */
function markPendingFromInvite() {
  if (!isLoggedUser()) return false;
  const state = readState();
  if (isSettled(state)) return false;
  if (hasProfile()) return false;
  if (state.pending === true) return true;
  state.pending = true;
  state.status = '';
  writeState(state);
  return true;
}

/**
 * 领取（并消费）待引导资格：一次性。
 * 消费发生在「即将展示」时，确保页面切换 / 登录恢复 / 冷启动不会重复弹出。
 * 若期间用户已补档或已处理，则顺手收敛状态并返回 false。
 * @returns {boolean} 本次是否应当展示引导
 */
function claimGuide() {
  if (!isLoggedUser()) return false;
  const state = readState();
  if (state.pending !== true) return false;
  if (isSettled(state) || hasProfile()) {
    state.pending = false;
    writeState(state);
    return false;
  }
  state.pending = false; // 先消费，再展示：任何路径都只弹一次
  writeState(state);
  return true;
}

/** 引导完成：档案已保存 */
function markDone() {
  if (!isLoggedUser()) return false;
  const state = readState();
  state.pending = false;
  state.status = 'done';
  return writeState(state);
}

/** 引导跳过：用户选择「稍后再说」，以后可从原有宝宝档案入口继续完善 */
function markSkipped() {
  if (!isLoggedUser()) return false;
  const state = readState();
  state.pending = false;
  state.status = 'skipped';
  return writeState(state);
}

/** 只读诊断：当前账号分区的引导状态（不修改任何数据） */
function readGuideState() {
  return readState();
}

module.exports = {
  GUIDE_STATE_KEY,
  markPendingFromInvite,
  claimGuide,
  markDone,
  markSkipped,
  readGuideState,
  hasProfile,
};
