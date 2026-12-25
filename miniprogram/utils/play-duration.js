/**
 * 陪伴时长规则（全端唯一口径）
 *
 * 展示与落库都只认这一套规则，避免弹窗、列表、日历各算一套：
 *   - 0 秒       → 不生成有效足迹（由调用方拦截，不进这里）
 *   - 1～59 秒   → durationMinutes = 0，展示「不足1分钟」，不计入总时长
 *   - ≥60 秒     → durationMinutes = floor(秒 / 60)
 *   - 未知时长   → durationMinutes = null，展示「时长未记录」
 *
 * 约定：分钟数一律向下取整，禁止四舍五入（90 秒 = 1 分钟，149 秒 = 2 分钟）。
 *
 * 单位口径（唯一）：
 *   - 落库/展示的统一单位是「分钟」（durationMinutes，整数）
 *   - 计时过程的原始单位是「毫秒/秒」（durationSeconds），仅用于换算，不直接展示
 *   - 读取任何记录都必须经过 resolveMinutes()：优先用 durationSeconds 精确换算，
 *     再退回 durationMinutes；历史版本曾把「凭证创建到结束」的间隔当分钟写入
 *     （出现 100 / 277 分钟这类数值），这里做一次只读兜底换算，不改库、不删数据
 */

/** 未知时长的展示文案 */
const UNKNOWN_TEXT = '时长未记录';
/** 短时体验（不足 1 分钟）的展示文案 */
const SHORT_TEXT = '不足1分钟';

/** 1～59 秒记为短时体验；>=60 秒向下取整；非法值返回 null（未知） */
function minutesFromSeconds(seconds) {
  if (seconds === null || seconds === undefined || seconds === '') return null;
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value < 60) return 0;
  return Math.floor(value / 60);
}

/**
 * 单条亲子陪伴的可信上限（分钟）。
 * 0-36 月龄的活动设计时长普遍 3-15 分钟，单次超过 90 分钟不具备可信度；
 * 历史异常值（100 / 277 等）按「秒」解释才落在合理区间，因此只做展示层换算。
 */
const LEGACY_IMPLAUSIBLE_MINUTES = 90;

/**
 * 解析单条记录的分钟数（列表、弹窗、汇总的唯一出口）。
 *   1) durationSeconds 存在且合法 → 精确换算（<60 秒 = 0，短时体验）
 *   2) 否则用 durationMinutes
 *   3) 没有秒数且分钟数明显不可能（> 90）→ 视为「秒被当成分钟」，按秒换算并保底 1 分钟
 * @returns {number|null} null = 未知时长
 */
function resolveMinutes(record) {
  if (!record || typeof record !== 'object') return null;

  const rawSeconds = record.durationSeconds;
  if (rawSeconds !== null && rawSeconds !== undefined && rawSeconds !== '') {
    const seconds = Number(rawSeconds);
    if (Number.isFinite(seconds) && seconds >= 0) {
      if (seconds < 60) return 0;
      return Math.floor(seconds / 60);
    }
  }

  const minutes = normalizeMinutes(record.durationMinutes);
  if (minutes === null) return null;
  if (minutes > LEGACY_IMPLAUSIBLE_MINUTES) {
    return Math.max(1, Math.floor(minutes / 60));
  }
  return minutes;
}

/**
 * 归一化已有的分钟数：
 *   - 非数字 / 负数 / NaN → null（未知，不猜、不补默认值）
 *   - 其余向下取整（历史数据里若出现小数，也按完整分钟算）
 */
function normalizeMinutes(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

/** 单条记录的时长文案 */
function formatDurationText(minutes) {
  const value = normalizeMinutes(minutes);
  if (value === null) return UNKNOWN_TEXT;
  if (value === 0) return SHORT_TEXT;
  return value + ' 分钟';
}

/** 是否是「短时体验」（明确 0 分钟，而不是未知） */
function isShort(minutes) {
  return normalizeMinutes(minutes) === 0;
}

/**
 * 汇总一组记录的时长（只累计有效的完整分钟）
 * @returns {{minutes:number, shortCount:number, unknownCount:number, totalCount:number}}
 */
function summarize(records) {
  const list = Array.isArray(records) ? records : [];
  let minutes = 0;
  let shortCount = 0;
  let unknownCount = 0;

  list.forEach(function (record) {
    const value = resolveMinutes(record);
    if (value === null) {
      unknownCount += 1;
    } else if (value === 0) {
      shortCount += 1;
    } else {
      minutes += value;
    }
  });

  return { minutes: minutes, shortCount: shortCount, unknownCount: unknownCount, totalCount: list.length };
}

/**
 * 汇总卡的时长文案（成长足迹列表 / 日历）
 *   有有效分钟 → 「陪伴 N 分钟」；存在未知记录时补一句，绝不把未知算成数字
 *   只有短时     → 「陪伴 不足1分钟」
 *   全部未知     → 「时长未记录」
 */
function formatSummaryText(summary) {
  const s = summary || {};
  const minutes = Number(s.minutes) || 0;
  const unknownCount = Number(s.unknownCount) || 0;
  const parts = [];

  if (minutes > 0) {
    parts.push('陪伴 ' + minutes + ' 分钟');
  } else if (Number(s.shortCount) > 0) {
    parts.push('陪伴 ' + SHORT_TEXT);
  } else {
    return UNKNOWN_TEXT;
  }

  if (unknownCount > 0) parts.push(unknownCount + ' 条' + UNKNOWN_TEXT);
  return parts.join(' · ');
}

module.exports = {
  UNKNOWN_TEXT,
  SHORT_TEXT,
  minutesFromSeconds,
  normalizeMinutes,
  resolveMinutes,
  LEGACY_IMPLAUSIBLE_MINUTES,
  formatDurationText,
  formatSummaryText,
  summarize,
  isShort,
};
