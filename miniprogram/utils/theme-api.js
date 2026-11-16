/**
 * 主题数据访问层（公开接口，游客可访问）
 *
 * 接口与响应结构以后端 backend/src/routes/public/themes.ts 为准：
 *   GET /api/public/themes
 *     { items: [{ id, title, subtitle, description, targetGoal, ageRange,
 *                 coverImage, isPaid, price, sortOrder, unlocked }] }
 *     （status 仅服务端内部使用，响应中已剥离；items 均为已发布主题，sortOrder 升序）
 *
 *   GET /api/public/themes/:id
 *     { theme: { id, title, subtitle, description, targetGoal, ageRange,
 *                coverImage, isPaid, price, sortOrder, unlocked },
 *       activities: [{ id, title, subtitle, ageRange, category, duration,
 *                      coverImage, accentColor, roleTag, sortOrder, locked }] }
 *     （activities 为该主题 approved 活动预览白名单，不含完整内容字段，
 *       已按 ThemeActivity.sortOrder 升序返回；offline/不存在统一 404）
 *
 * 约定：
 *   - 永不 reject，返回结构恒为 { ok, data, error }
 *   - 服务器字段原样透传，绝不与本地 themes.js 的 isPaid/price/unlocked 混写
 */
const { API_ENABLED, API_PREFIX } = require('../config/env');
const { request } = require('./request');
const { resolveAssetUrl } = require('./asset-url');
const { guessCoverPath } = require('./activity-cover');

/** 把 request 的错误对象原样透传，http 错误时补一个 code 便捷字段（来自后端 body.code） */
function normalizeError(error) {
  if (!error) return null;
  const out = Object.assign({}, error);
  if (out.type === 'http' && out.body && out.body.code) {
    out.code = out.body.code;
  }
  return out;
}

function fail(error) {
  return { ok: false, data: null, error: normalizeError(error) };
}

/** 校验主题列表项结构（按后端 THEME_PUBLIC_SELECT + unlocked） */
function validateThemeItem(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return '第 ' + index + ' 项不是对象';
  }
  if (typeof item.id !== 'string' || item.id === '') {
    return '第 ' + index + ' 项缺少 id';
  }
  if (typeof item.title !== 'string' || item.title === '') {
    return '第 ' + index + ' 项缺少 title';
  }
  if (typeof item.isPaid !== 'boolean') {
    return '第 ' + index + ' 项 isPaid 非布尔';
  }
  if (typeof item.unlocked !== 'boolean') {
    return '第 ' + index + ' 项 unlocked 非布尔';
  }
  if (typeof item.sortOrder !== 'number') {
    return '第 ' + index + ' 项缺少 sortOrder';
  }
  return null;
}

/**
 * 拉取已发布主题列表（游客可访问，无需登录）
 * @returns {Promise<{ok:boolean,data:object|null,error:object|null}>}
 *   成功时 data = { items, source: 'api' }
 */
function fetchThemes(options) {
  const opts = options || {};

  if (!API_ENABLED) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'disabled', message: '当前环境未启用主题接口' },
    });
  }

  return request({
    path: API_PREFIX + '/themes',
    method: 'GET',
  }).then(function (res) {
    if (!res.ok) return fail(res.error);

    const payload = res.data;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail({ type: 'json', message: '响应结构异常：响应不是对象' });
    }
    if (!Array.isArray(payload.items)) {
      return fail({ type: 'json', message: '响应结构异常：items 不是数组' });
    }
    for (let i = 0; i < payload.items.length; i += 1) {
      const reason = validateThemeItem(payload.items[i], i);
      if (reason) return fail({ type: 'json', message: '响应结构异常：' + reason });
    }

    return {
      ok: true,
      data: {
        items: payload.items.map(function (t) {
          return t && typeof t === 'object'
            ? Object.assign({}, t, { coverImage: resolveAssetUrl(t.coverImage) })
            : t;
        }),
        source: 'api',
      },
      error: null,
    };
  });
}

/**
 * 拉取单个主题详情（含活动预览，游客可访问，无需登录）
 * @param {string} id 主题 ID
 * @returns {Promise<{ok:boolean,data:object|null,error:object|null}>}
 *   成功时 data = { theme, activities, source: 'api' }
 */
function fetchThemeDetail(id) {
  if (typeof id !== 'string' || id === '') {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '主题 ID 非法' },
    });
  }

  if (!API_ENABLED) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'disabled', message: '当前环境未启用主题接口' },
    });
  }

  return request({
    path: API_PREFIX + '/themes/' + encodeURIComponent(id),
    method: 'GET',
  }).then(function (res) {
    if (!res.ok) return fail(res.error);

    const payload = res.data;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail({ type: 'json', message: '响应结构异常：响应不是对象' });
    }
    const theme = payload.theme;
    if (!theme || typeof theme !== 'object') {
      return fail({ type: 'json', message: '响应结构异常：缺少 theme 对象' });
    }
    const themeCheck = validateThemeItem(theme, 0);
    if (themeCheck) {
      return fail({ type: 'json', message: '响应结构异常：theme.' + themeCheck.replace(/^第 0 项 /, '') });
    }
    if (typeof theme.id !== 'string' || theme.id !== id) {
      return fail({ type: 'json', message: '响应结构异常：theme.id 与请求不一致' });
    }
    if (!Array.isArray(payload.activities)) {
      return fail({ type: 'json', message: '响应结构异常：activities 不是数组' });
    }
    for (let i = 0; i < payload.activities.length; i += 1) {
      const act = payload.activities[i];
      if (!act || typeof act !== 'object' || typeof act.id !== 'string' || act.id === '') {
        return fail({ type: 'json', message: '响应结构异常：第 ' + i + ' 个活动预览缺少 id' });
      }
    }

    return {
      ok: true,
      data: {
        theme: Object.assign({}, theme, { coverImage: resolveAssetUrl(theme.coverImage) }),
        activities: payload.activities.map(function (act) {
          if (!act || typeof act !== 'object') return act;
          // 活动封面缺失时按真实素材做确定映射（与活动列表同一套规则）
          const cover = act.coverImage || guessCoverPath(act);
          return Object.assign({}, act, { coverImage: resolveAssetUrl(cover) });
        }),
        source: 'api',
      },
      error: null,
    };
  });
}

module.exports = {
  fetchThemes,
  fetchThemeDetail,
};
