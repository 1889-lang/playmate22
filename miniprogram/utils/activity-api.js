/**
 * 活动数据访问层
 *
 * 数据来源优先级（列表与审核状态）：
 *   服务器 API  →  本地缓存  →  本地正式数据（兜底）
 *
 * 本地正式数据（data/activities.js）只承担两件事：
 *   1) 网络不可用时的兜底列表
 *   2) 按 id 补齐 API 未返回的详情字段（steps / safetyReminder 等）
 * 本地 reviewStatus 绝不覆盖服务器结果。
 */
const { API_ENABLED, API_PREFIX, CACHE_KEY, CACHE_TTL } = require('../config/env');
const { request } = require('./request');
const { resolveAssetUrl } = require('./asset-url');
const { guessCoverPath } = require('./activity-cover');
const localData = require('../data/activities');

/** 缓存只保存列表字段，不保存 steps 等大字段 */
const LIST_FIELDS = [
  'id',
  'title',
  'subtitle',
  'ageRange',
  'category',
  'duration',
  'coverImage',
  'accentColor',
  // 收费状态：仅用于列表角标与提示文案；真正的参与权限由服务端判定
  'pricingType',
  'pricingThemeId',
  'pricingLabel',
];

/** 仅用于补齐 API 缺失字段的详情字段，不含任何审核字段 */
const DETAIL_FIELDS = [
  'subtitle',
  'coverImage',
  'materials',
  'prerequisite',
  'steps',
  'parentPrompt',
  'observationTips',
  'alternativePlay',
  'developmentalDomain',
  'safetyReminder',
  'stopCondition',
  'source',
];

const ID_PATTERN = /^act-\d{2,}$/;

function getLocalList() {
  const raw = (localData && localData.INITIAL_ACTIVITIES) || [];
  return Array.isArray(raw) ? raw : [];
}

/**
 * 本地已审核活动：仅 approved 且 isReviewed 为 true
 *
 * 必须走 mergeActivityDetail：本地 data/activities.js 里有 7 条活动
 * （act-07/09/11/12/13/16/18）本身不带 coverImage，封面全靠 activity-cover 的
 * 确定映射。此前这里直接返回原始对象，接口不可用或首屏先渲染本地数据时，
 * 这 7 条活动的封面就是空的 —— 真机上表现正是「只有这几个活动没有图片」。
 */
function getLocalApprovedActivities() {
  return getLocalList()
    .filter(function (item) {
      return item && item.reviewStatus === 'approved' && item.isReviewed === true;
    })
    .map(mergeActivityDetail);
}

/**
 * 首页每日推荐候选池筛选（产品规则 2026-11-20）
 *
 * 每日推荐位只展示同时满足以下三项的活动：
 *   1) reviewStatus === 'approved'（已审核通过）
 *   2) pricingType === 'free'（明确免费；NULL 待配置、vip 会员专享一律排除）
 *   3) 没有 pricingThemeId（付费专题门槛；防止脏数据把免费活动关联到付费主题）
 *
 * 约定：
 *   - 只做筛选，返回全新数组，绝不改写活动本身的收费属性（推荐不改变收费配置）；
 *   - 只服务于首页推荐，活动宝库（vault）展示全部已审核活动，不受本函数影响；
 *   - 本地 data/activities.js 不带 pricingType（等同未配置），因此本地兜底数据默认
 *     不进入推荐位；服务端收费配置返回后才会填充——这是刻意的保守行为，不用收费
 *     或待配置活动补位。
 */
function isHomeRecommendable(activity) {
  if (!activity || !activity.id) return false;
  if (activity.reviewStatus !== 'approved') return false;
  if (activity.pricingType !== 'free') return false;
  if (activity.pricingThemeId) return false;
  return true;
}

function filterHomeRecommended(list) {
  return (Array.isArray(list) ? list : []).filter(isHomeRecommendable);
}

function findLocalById(id) {
  if (!id) return null;
  const list = getLocalList();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] && String(list[i].id) === String(id)) return list[i];
  }
  return null;
}

function isBlank(value) {
  return value === undefined || value === null || value === '';
}

/**
 * 详情合并：服务器字段优先，服务器缺失（null/undefined/空串）时才用本地补齐。
 * 审核字段（isReviewed / reviewStatus / auditReason）一律不由本地写入。
 */
function mergeActivityDetail(item) {
  if (!item || !item.id) return item;
  const local = findLocalById(item.id);
  const merged = Object.assign({}, item);

  // 封面图外置（D10 方案 A）：无论来自服务器（'/assets/...' 相对路径）还是本地数据
  //（已是绝对 URL），统一在此解析，下游页面拿到的恒为可直接渲染的地址。
  // 封面缺失（服务器与本地都没有）时，按真实存在的素材做一次确定映射，
  // 仍匹配不到才留空——不拿无关默认图冒充。
  if (!isBlank(merged.coverImage)) {
    merged.coverImage = resolveAssetUrl(merged.coverImage);
  }

  // 服务器已保证只返回 approved；仅当对象本身没有审核态时才补标记，
  // 绝不用本地数据覆盖已有审核结果（含本地 pending 活动）。
  if (isBlank(merged.reviewStatus)) {
    merged.reviewStatus = 'approved';
    merged.isReviewed = true;
  }

  if (!local) {
    if (isBlank(merged.coverImage)) {
      const guessedNoLocal = guessCoverPath(merged);
      if (guessedNoLocal) merged.coverImage = resolveAssetUrl(guessedNoLocal);
    }
    return merged;
  }

  DETAIL_FIELDS.forEach(function (field) {
    if (isBlank(merged[field]) && !isBlank(local[field])) {
      merged[field] = local[field];
    }
  });

  // 兜底映射必须在本地字段补齐之后：只有服务器与本地都没图时才推断
  if (isBlank(merged.coverImage)) {
    const guessed = guessCoverPath(merged);
    if (guessed) merged.coverImage = resolveAssetUrl(guessed);
  }

  return merged;
}

/** 给列表统一补上 approved 标记 + 详情字段 */
function normalizeList(items) {
  return items.map(mergeActivityDetail);
}

function pickListFields(item) {
  const out = {};
  LIST_FIELDS.forEach(function (field) {
    out[field] = item[field] === undefined ? null : item[field];
  });
  return out;
}

function readCache() {
  try {
    const raw = wx.getStorageSync(CACHE_KEY);
    if (!raw || !Array.isArray(raw.items) || typeof raw.ts !== 'number') return null;
    return { items: raw.items, ts: raw.ts, fresh: Date.now() - raw.ts < CACHE_TTL };
  } catch (e) {
    return null;
  }
}

function writeCache(items) {
  try {
    wx.setStorageSync(CACHE_KEY, {
      ts: Date.now(),
      items: items.map(pickListFields),
    });
  } catch (e) {
    // 缓存写入失败不影响页面渲染
  }
}

/** 读取缓存（含过期数据），无缓存返回 null */
function getCachedActivities() {
  const cached = readCache();
  if (!cached || cached.items.length === 0) return null;
  return {
    ok: true,
    data: { items: normalizeList(cached.items), source: 'cache', fresh: cached.fresh, ts: cached.ts },
    error: null,
  };
}

/** 校验接口响应：{ items, total, page, pageSize } */
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: '响应不是对象（可能返回了 HTML）' };
  }
  if (!Array.isArray(payload.items)) {
    return { ok: false, reason: 'items 不是数组' };
  }
  if (typeof payload.total !== 'number') {
    return { ok: false, reason: 'total 不是数字' };
  }
  for (let i = 0; i < payload.items.length; i += 1) {
    const item = payload.items[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, reason: '第 ' + i + ' 项不是对象' };
    }
    if (typeof item.id !== 'string' || !ID_PATTERN.test(item.id)) {
      return { ok: false, reason: '第 ' + i + ' 项 id 非法' };
    }
    if (typeof item.title !== 'string' || item.title === '') {
      return { ok: false, reason: '第 ' + i + ' 项缺少 title' };
    }
    if (typeof item.ageRange !== 'string' || typeof item.category !== 'string') {
      return { ok: false, reason: '第 ' + i + ' 项缺少 ageRange/category' };
    }
    if (typeof item.duration !== 'string') {
      return { ok: false, reason: '第 ' + i + ' 项缺少 duration' };
    }
  }
  return { ok: true };
}

/** 单页最大条数（与后端 pageSize maximum=50 一致） */
const PAGE_SIZE = 50;
/** 全量拉取的最大页数保护，避免异常 total 造成无限请求 */
const MAX_PAGES = 10;

function fetchActivityPage(page) {
  return request({
    path: API_PREFIX + '/activities?page=' + page + '&pageSize=' + PAGE_SIZE,
    method: 'GET',
  });
}

/** 按 id 去重（翻页期间数据变动可能造成跨页重复） */
function dedupeById(items) {
  const seen = {};
  const out = [];
  items.forEach(function (item) {
    const key = String(item && item.id);
    if (seen[key]) return;
    seen[key] = true;
    out.push(item);
  });
  return out;
}

/**
 * 全量拉取已审核活动：先拉第一页拿到 total，再按需拉剩余页。
 * 任一页失败即整体失败，绝不返回"半截列表"冒充完整数据。
 */
function requestAllActivities() {
  return fetchActivityPage(1).then(function (first) {
    if (!first.ok) return first;

    const checked = validatePayload(first.data);
    if (!checked.ok) {
      return {
        ok: false,
        data: null,
        error: { type: 'json', message: '响应结构异常：' + checked.reason },
      };
    }

    const total = first.data.total;
    const pageCount = Math.min(Math.ceil(total / PAGE_SIZE), MAX_PAGES);
    if (pageCount <= 1) {
      return { ok: true, data: { items: first.data.items, total: total }, error: null };
    }

    const tasks = [];
    for (let p = 2; p <= pageCount; p += 1) tasks.push(fetchActivityPage(p));

    return Promise.all(tasks).then(function (pages) {
      const merged = first.data.items.slice();
      for (let i = 0; i < pages.length; i += 1) {
        const res = pages[i];
        if (!res.ok) return res;
        const pageChecked = validatePayload(res.data);
        if (!pageChecked.ok) {
          return {
            ok: false,
            data: null,
            error: { type: 'json', message: '响应结构异常：' + pageChecked.reason },
          };
        }
        merged.push.apply(merged, res.data.items);
      }
      return { ok: true, data: { items: dedupeById(merged), total: total }, error: null };
    });
  });
}

/**
 * 拉取已审核活动
 * @param {object} [options]
 * @param {boolean} [options.force] true 表示跳过"新鲜缓存直接返回"的捷径，强制走网络
 * @returns {Promise<{ok:boolean,data:object|null,error:object|null}>}
 */
function fetchApprovedActivities(options) {
  const opts = options || {};

  if (!opts.force) {
    const cached = readCache();
    if (cached && cached.fresh) {
      return Promise.resolve({
        ok: true,
        data: { items: normalizeList(cached.items), source: 'cache', total: cached.items.length },
        error: null,
      });
    }
  }

  if (!API_ENABLED) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'disabled', message: '当前环境未启用活动接口' },
    });
  }

  return requestAllActivities().then(function (res) {
    if (!res.ok) {
      return { ok: false, data: null, error: res.error };
    }

    const items = normalizeList(res.data.items);
    if (items.length > 0) writeCache(items);

    return {
      ok: true,
      data: { items: items, source: 'api', total: res.data.total },
      error: null,
    };
  });
}

/**
 * 拉取单个活动详情
 *   GET /api/public/activities/:id
 *   后端响应结构（backend/src/routes/public/activities.ts）：
 *     200 → { activity: { ...全部业务字段（不含审计字段 isReviewed/reviewStatus/auditReason） } }
 *     403 → { code: 'ENTITLEMENT_REQUIRED', message: '该活动属于付费主题，解锁后可查看完整内容' }
 *     404 → { code: 'NOT_FOUND', message: '活动不存在' }（未审核/不存在/offline 主题统一 404）
 *
 * 安全约定：
 *   - 403（权益不足）：绝对不调用 mergeActivityDetail，不从本地数据补齐被锁定的详情，
 *     后端错误码原样保留，不伪装成网络错误
 *   - 404：保留真实状态码
 *   - 仅在 200 且权益校验已通过时，才允许 mergeActivityDetail 用本地补齐服务器为空的字段
 */
function fetchActivityDetail(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '活动 ID 非法' },
    });
  }

  if (!API_ENABLED) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'disabled', message: '当前环境未启用活动接口' },
    });
  }

  return request({
    path: API_PREFIX + '/activities/' + encodeURIComponent(id),
    method: 'GET',
  }).then(function (res) {
    if (!res.ok) {
      // 原样透传错误（type/statusCode/body 不变），http 错误时补一个 code 便捷字段
      const error = Object.assign({}, res.error);
      if (error.type === 'http' && error.body && error.body.code) {
        error.code = error.body.code;
      }
      return { ok: false, data: null, error: error };
    }

    const payload = res.data;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ok: false,
        data: null,
        error: { type: 'json', message: '响应结构异常：响应不是对象' },
      };
    }
    const activity = payload.activity;
    if (!activity || typeof activity !== 'object' || Array.isArray(activity)) {
      return {
        ok: false,
        data: null,
        error: { type: 'json', message: '响应结构异常：缺少 activity 对象' },
      };
    }
    if (typeof activity.id !== 'string' || activity.id !== id) {
      return {
        ok: false,
        data: null,
        error: { type: 'json', message: '响应结构异常：activity.id 与请求不一致' },
      };
    }

    // 走到这里意味着后端已通过权益校验并返回完整内容，才允许本地补齐空字段
    return {
      ok: true,
      data: { activity: mergeActivityDetail(activity), source: 'api' },
      error: null,
    };
  });
}

module.exports = {
  getLocalApprovedActivities,
  getCachedActivities,
  fetchApprovedActivities,
  fetchActivityDetail,
  mergeActivityDetail,
  findLocalById,
  isHomeRecommendable,
  filterHomeRecommended,
  LIST_FIELDS,
  DETAIL_FIELDS,
};
