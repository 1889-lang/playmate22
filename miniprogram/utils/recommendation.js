/**
 * 状态选玩法推荐（U/E/L/H 四状态统一版）
 *
 * 纯函数模块：不读写本地存储、不发请求、不改写活动数据。
 * 权限边界：审核与收费过滤复用 activity-api.filterHomeRecommended，
 *           本模块只做映射匹配、月龄匹配、状态与场景筛选、理由生成与稳定排序。
 * 映射边界：只认 mappingReviewStatus === 'reviewed' 的正式映射，
 *           pending_review 一律排除；是否可玩最终仍由服务端详情权限接口判定。
 * U 为无偏好状态：优先使用同月龄 U 专属映射；没有 U 专属映射时，
 *   才把同月龄其它已复核映射作为通用灵感，绝不跨月龄补位。
 */
const activityApi = require('./activity-api');
const stateMap = require('../data/activity-state-map');

const AGE_BANDS = [
  { label: '1-3个月', min: 1, max: 3 },
  { label: '4-6个月', min: 4, max: 6 },
  { label: '7-9个月', min: 7, max: 9 },
  { label: '10-12个月', min: 10, max: 12 },
  { label: '13-18个月', min: 13, max: 18 },
  { label: '19-24个月', min: 19, max: 24 },
  { label: '25-30个月', min: 25, max: 30 },
  { label: '31-36个月', min: 31, max: 36 }
];

const STATES = ['U', 'E', 'L', 'H'];
const STATE_LABELS = {
  U: '不知道玩什么',
  E: '精力旺盛',
  L: '烦躁，想低刺激',
  H: '换个人来陪'
};
const MAX_RECOMMENDATIONS = 3;

const EMPTY_MESSAGES = {
  noProfile: '先选择宝宝月龄，再为你推荐合适的玩法。',
  tooYoung: '这个月龄的专属玩法还在准备中。',
  bandPreparing: '这个月龄的玩法正在整理，先去活动宝库看看吧。',
  serverError: '暂时无法获取可推荐的玩法，请稍后再试。',
  loading: '正在获取可推荐的玩法…',
  noEligible: '暂时没有符合条件的免费玩法。'
};

/** 数字月龄 → 标准月龄区间；0、null、越界或非整数一律返回 null（不猜、不设默认值） */
function monthsToAgeBand(months) {
  return getAgeBandStatus(months).band;
}

function getAgeBandStatus(months) {
  if (months === null || months === undefined || months === '') {
    return { band: null, code: 'missing' };
  }
  const num = Number(months);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0 || num > 36) {
    return { band: null, code: 'invalid' };
  }
  if (num === 0) {
    return { band: null, code: 'tooYoung' };
  }
  for (let i = 0; i < AGE_BANDS.length; i += 1) {
    const band = AGE_BANDS[i];
    if (num >= band.min && num <= band.max) {
      return { band: band.label, code: 'ok' };
    }
  }
  return { band: null, code: 'invalid' };
}

function getMapping(activityId) {
  return stateMap.getActivityStateMap(activityId);
}

function cleanTitle(title) {
  if (!title) return '';
  return String(title).replace(/[(（][^)）]*[)）]/g, '').trim();
}

/**
 * 推荐理由只引用真实存在的字段：
 * 映射表的 scene/primaryAgeBand、活动的 duration、materials、steps。
 * 只把 materials 中真实存在的材料写成理由，不从步骤里臆造必需材料。
 */
function buildRecommendationReasons(activity, mapping) {
  const reasons = [];
  if (!activity || !mapping) return reasons;

  if (mapping.primaryAgeBand) {
    reasons.push('适合 ' + mapping.primaryAgeBand.replace('个月', ' 个月'));
  }
  if (mapping.scene) {
    reasons.push(mapping.scene === '室内' ? '室内即可玩' : '适合' + mapping.scene + '场景');
  }
  if (activity.duration) {
    reasons.push('约 ' + activity.duration);
  }

  const material = Array.isArray(activity.materials) && activity.materials.length
    ? String(activity.materials[0] || '')
    : '';
  const stepTitle = activity.steps && activity.steps.length && activity.steps[0]
    ? String(activity.steps[0].title || '')
    : '';

  if (material && material.indexOf('非必须') < 0 && material.indexOf('无特殊材料') < 0) {
    reasons.push('使用' + material);
  } else if (stepTitle) {
    reasons.push('可以从' + stepTitle + '开始');
  }
  return reasons;
}

/** 稳定排序：先保留 U 专属映射优先级，再按服务端原列表顺序，不随机、不为凑数重排 */
function stableSort(items) {
  return items.slice().sort((a, b) => {
    const ap = a.priority === undefined ? 0 : a.priority;
    const bp = b.priority === undefined ? 0 : b.priority;
    if (ap !== bp) return ap - bp;
    if (a.order !== b.order) return a.order - b.order;
    return String(a.id).localeCompare(String(b.id));
  });
}

function emptyResult(state, message, code, action, ageBand) {
  return {
    items: [],
    message,
    state,
    ageBand: ageBand || '',
    emptyCode: code,
    emptyAction: action || ''
  };
}

function isReviewedAllowed(activity) {
  if (!Object.prototype.hasOwnProperty.call(activity, 'isReviewed')) return true;
  return activity.isReviewed === true;
}

function normalizeState(state) {
  const s = String(state || 'U').toUpperCase();
  return STATES.indexOf(s) >= 0 ? s : 'U';
}

function mappingAllowsState(mapping, state) {
  return !!(mapping && Array.isArray(mapping.stateTags) && mapping.stateTags.indexOf(state) >= 0);
}

/**
 * 生成指定状态的推荐（默认 U，保持首版行为）。
 * @param {object} options
 * @param {string} [options.state='U'] U | E | L | H
 * @param {number|null} options.months 用户真实选择的 currentMonths
 * @param {Array} options.activities 服务端已审核活动列表（权威来源）
 * @param {string} options.sourceStatus ready | loading | error
 * @param {string} [options.scenePreference] 'indoor' 时在 L 状态优先室内，外出备选需显式指定 outdoor/venue
 * @returns {{items: Array, message: string, state: string}}
 */
function buildRecommendations(options) {
  const opts = options || {};
  const state = normalizeState(opts.state);
  const sourceStatus = opts.sourceStatus || 'ready';

  if (sourceStatus === 'error') {
    return emptyResult(state, EMPTY_MESSAGES.serverError, 'serverError', 'retry');
  }
  if (sourceStatus !== 'ready') {
    return emptyResult(state, EMPTY_MESSAGES.loading, 'loading', '');
  }

  const ageStatus = getAgeBandStatus(opts.months);
  if (ageStatus.code === 'missing' || ageStatus.code === 'invalid') {
    return emptyResult(state, EMPTY_MESSAGES.noProfile, 'noProfile', 'profile');
  }
  if (ageStatus.code === 'tooYoung') {
    return emptyResult(state, EMPTY_MESSAGES.tooYoung, 'tooYoung', 'profile');
  }

  // 审核与收费过滤复用首页既有逻辑，不在此处复制权限规则
  const eligible = activityApi.filterHomeRecommended(
    Array.isArray(opts.activities) ? opts.activities : []
  ).filter(isReviewedAllowed);

  const scenePreference = opts.scenePreference || '';
  const items = [];
  // 结果去重：同一活动只出现一次（翻页、缓存合并、重复入参都可能带来同 id）
  const seenIds = Object.create(null);
  eligible.forEach(function (activity, index) {
    const dedupeKey = String((activity && activity.id) || '');
    if (!dedupeKey || seenIds[dedupeKey]) return;
    seenIds[dedupeKey] = true;

    const mapping = getMapping(activity.id);
    // 未复核映射（含 E 待复核、act-189、act-119）一律排除
    if (!mapping || mapping.mappingReviewStatus !== 'reviewed') return;
    if (mapping.primaryAgeBand !== ageStatus.band) return;

    const explicitStateMatch = mappingAllowsState(mapping, state);
    // U 没有偏好，可在同月龄缺少 U 专属映射时使用其它已复核状态作为通用灵感；
    // E/L/H 有明确状态要求，绝不跨状态补位。
    const isUFallback = state === 'U' && !explicitStateMatch;
    if (!explicitStateMatch && !isUFallback) return;

    // H 是“交接卡”：缺少独立玩法或安全提醒时不得推荐，避免接手者只能依赖原陪伴者解释。
    if (state === 'H') {
      if (!String(mapping.hBriefPlay || '').trim()) return;
      if (!String(activity.safetyReminder || '').trim()) return;
    }

    // L 状态：默认优先室内；只有显式指定外出偏好时才展示户外/场馆备选
    if (state === 'L' && mapping.scene !== '室内') {
      if (scenePreference !== 'outdoor' && scenePreference !== 'venue') return;
      if (scenePreference === 'outdoor' && mapping.scene !== '户外') return;
      if (scenePreference === 'venue' && mapping.scene !== '场馆') return;
    }

    const reasons = buildRecommendationReasons(activity, mapping);
    if (isUFallback) reasons.push('这个月龄的通用玩法');
    if (state === 'H' && mapping.hBriefPlay) {
      reasons.push('约 3 分钟，接手就能玩');
    }

    items.push({
      id: activity.id,
      title: activity.title || '',
      cleanTitle: cleanTitle(activity.title),
      category: activity.category || '',
      duration: activity.duration || '',
      coverImage: activity.coverImage || '',
      reasons: reasons,
      hBriefPlay: state === 'H' ? (mapping.hBriefPlay || '') : '',
      // H 交接卡片的必要安全提醒：直接取活动库真实字段原文，不截断、不改写。
      // 服务端活动经 normalizeList 会从本地补齐 safetyReminder；取不到时为空，页面据此隐藏该行。
      hSafety: state === 'H' ? String(activity.safetyReminder || '').trim() : '',
      matchType: isUFallback ? 'ageFallback' : 'stateMatch',
      priority: isUFallback ? 1 : 0,
      order: index
    });
  });

  if (items.length) {
    return {
      items: stableSort(items).slice(0, MAX_RECOMMENDATIONS),
      message: '',
      state,
      ageBand: ageStatus.band,
      emptyCode: '',
      emptyAction: ''
    };
  }

  return Object.assign(emptyResult(
    state,
    EMPTY_MESSAGES.noEligible,
    'noEligible',
    'library',
    ageStatus.band
  ), {
    emptyTitle: '这个状态暂时没有可推荐的免费玩法',
    emptyDesc: ageStatus.band + '暂无同时满足已审核、明确免费且状态匹配的活动；没有使用待审或收费未配置活动补位。'
  });
}

module.exports = {
  AGE_BANDS,
  STATES,
  STATE_LABELS,
  MAX_RECOMMENDATIONS,
  EMPTY_MESSAGES,
  monthsToAgeBand,
  getAgeBandStatus,
  getMapping,
  buildRecommendationReasons,
  stableSort,
  buildRecommendations
};
