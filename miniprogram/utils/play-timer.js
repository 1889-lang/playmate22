/**
 * 陪伴计时器（本地会话状态）
 *
 * 设计约束（与账号隔离改造保持一致）：
 *   - 只有用户真正点击「开始陪伴」才调用 start()；打开卡片/浏览详情/申请凭证都不算
 *   - 起点用毫秒时间戳，只存本机；服务端另有凭证 startedAt 做交叉校验
 *   - 状态带账号分区（account-scope）：换账号后读不到上一个账号的计时
 *   - 页面切换、重新进入后可用 restore() 恢复（状态已落 storage，不依赖页面实例）
 *   - 超过凭证有效期（2 小时）视为失效：不产生超长时长，按「未知」处理
 *
 * 只做计时，不写任何成长足迹；落库由 commitFootprint 统一负责。
 */
const accountScope = require('./account-scope');

const TIMER_KEY = 'pm_play_timer';
/** 与后端 activity_sessions TTL 对齐：超过 2 小时的计时不再可信 */
const MAX_SESSION_MS = 2 * 60 * 60 * 1000;
/** 允许的客户端时钟超前量（防止系统时间轻微跑快把自己判成非法） */
const FUTURE_TOLERANCE_MS = 60 * 1000;

function readRaw() {
  try {
    const raw = wx.getStorageSync(TIMER_KEY);
    return raw && typeof raw === 'object' ? raw : null;
  } catch (e) {
    return null;
  }
}

function writeRaw(state) {
  try {
    wx.setStorageSync(TIMER_KEY, state);
    return true;
  } catch (e) {
    return false;
  }
}

function removeRaw() {
  try {
    wx.removeStorageSync(TIMER_KEY);
  } catch (e) {}
}

/**
 * 开始计时（唯一入口：开始陪伴）
 * @param {{activityId?:string, sessionId?:string, startedAt?:number}} options
 */
function start(options) {
  const opts = options || {};
  const startedAt = typeof opts.startedAt === 'number' && Number.isFinite(opts.startedAt)
    ? opts.startedAt
    : Date.now();

  const state = {
    scope: accountScope.getScope(),
    activityId: opts.activityId ? String(opts.activityId) : '',
    sessionId: opts.sessionId ? String(opts.sessionId) : '',
    startedAt: startedAt,
  };
  writeRaw(state);
  return state;
}

/**
 * 凭证异步返回后补写 sessionId（只更新本账号、同活动、尚未结束的计时）
 */
function attachSession(sessionId, activityId) {
  if (!sessionId) return null;
  const raw = readRaw();
  if (!raw || String(raw.scope) !== String(accountScope.getScope())) return null;
  if (activityId && String(raw.activityId) !== String(activityId)) return null;
  raw.sessionId = String(sessionId);
  writeRaw(raw);
  return raw;
}

/**
 * 读取当前有效计时（页面前后台切换后恢复用）
 * @returns {null|{scope,activityId,sessionId,startedAt,elapsedMs,elapsedSeconds}}
 */
function peek(now) {
  const raw = readRaw();
  if (!raw) return null;
  if (String(raw.scope) !== String(accountScope.getScope())) return null;

  const startedAt = Number(raw.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;

  const current = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const elapsedMs = current - startedAt;
  // 时钟回拨或起点在未来（超出容忍）：不可信，按未计时处理，但不删除别人的数据
  if (elapsedMs < 0 || elapsedMs > MAX_SESSION_MS) return null;

  return {
    scope: String(raw.scope),
    activityId: raw.activityId ? String(raw.activityId) : '',
    sessionId: raw.sessionId ? String(raw.sessionId) : '',
    startedAt: startedAt,
    elapsedMs: elapsedMs,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
  };
}

/**
 * 结束并取走本次计时（幂等：取走后状态即清空，重复调用不会得到第二次时长）
 * @returns {{ok:boolean, reason?:string, startedAt?:number, endedAt?:number,
 *            elapsedMs?:number, elapsedSeconds?:number, sessionId?:string, activityId?:string}}
 */
function finish(now) {
  const raw = readRaw();
  if (!raw) return { ok: false, reason: 'missing' };
  if (String(raw.scope) !== String(accountScope.getScope())) {
    // 别的账号的计时：不读、不改、不删，直接视为本次没有计时
    return { ok: false, reason: 'scope' };
  }

  const startedAt = Number(raw.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) {
    removeRaw();
    return { ok: false, reason: 'invalid-start' };
  }

  const endedAt = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const elapsedMs = endedAt - startedAt;

  if (elapsedMs < 0) {
    return { ok: false, reason: 'clock-rollback' };
  }
  if (startedAt > endedAt + FUTURE_TOLERANCE_MS) {
    return { ok: false, reason: 'future-start' };
  }
  if (elapsedMs > MAX_SESSION_MS) {
    removeRaw();
    return { ok: false, reason: 'expired' };
  }

  removeRaw();
  return {
    ok: true,
    startedAt: startedAt,
    endedAt: endedAt,
    elapsedMs: elapsedMs,
    elapsedSeconds: Math.floor(elapsedMs / 1000),
    activityId: raw.activityId ? String(raw.activityId) : '',
    sessionId: raw.sessionId ? String(raw.sessionId) : '',
  };
}

/** 丢弃当前计时（保存成功后 / 明确放弃时调用） */
function clear() {
  removeRaw();
}

module.exports = {
  TIMER_KEY,
  MAX_SESSION_MS,
  start,
  attachSession,
  peek,
  restore: peek,
  finish,
  clear,
};
