/**
 * 成长足迹数据访问层（需要用户身份）
 *
 * 后端接口（backend/src/routes/public/records.ts）：
 *   POST /api/public/activity-sessions  申请活动参与凭证（P1，防伪造有效游戏使用）
 *        body { activityId } → { sessionId, activityId, startedAt, expiresAt, minSeconds }
 *   GET  /api/public/records?page&pageSize&dateFrom&dateTo
 *        → { items: [{ id, activityId, activityTitle, durationMinutes, totalCount,
 *                       mood, coverImage, playedAt, legacyId, createdAt }], total, page, pageSize }
 *   POST /api/public/records
 *        body { activityId?, activityTitle, durationMinutes?, totalCount?, mood?,
 *               coverImage?, playedAt?, legacyId?, sessionId? }
 *        → { record, duplicated, verified }
 *
 * 本地足迹与服务器记录的对应关系：
 *   本地 record.id（footprint_xxx / seed-x）→ 服务器 legacyId（幂等键）
 *   服务器 playedAt → 本地 date（YYYY-MM-DD，本地时区）
 */
const { API_PREFIX } = require('../config/env');
const { userRequest } = require('./user-request');
const { resolveAssetUrl } = require('./asset-url');

const DEFAULT_PAGE_SIZE = 50;
/** 拉取全量时最多翻页数，避免异常 total 造成无限请求 */
const MAX_PAGES = 10;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区的 YYYY-MM-DD */
function toLocalDateString(date) {
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
}

/** 本地记录 → 服务器请求体 */
function toServerPayload(record) {
  const rec = record || {};
  const payload = {
    activityTitle: String(rec.activityTitle || '陪玩活动').slice(0, 120),
  };

  if (rec.activityId) payload.activityId = String(rec.activityId).slice(0, 16);
  if (typeof rec.durationMinutes === 'number') payload.durationMinutes = rec.durationMinutes;
  if (typeof rec.totalCount === 'number') payload.totalCount = rec.totalCount;
  if (rec.mood) payload.mood = String(rec.mood).slice(0, 64);
  if (rec.coverImage) payload.coverImage = String(rec.coverImage).slice(0, 255);

  // 打卡时间：优先用本地记录的 date（当天中午，避免时区跨日），其次 timestamp
  if (rec.date && /^\d{4}-\d{2}-\d{2}$/.test(rec.date)) {
    const parts = rec.date.split('-');
    payload.playedAt = new Date(
      Number(parts[0]),
      Number(parts[1]) - 1,
      Number(parts[2]),
      12, 0, 0, 0,
    ).toISOString();
  } else if (typeof rec.timestamp === 'number') {
    payload.playedAt = new Date(rec.timestamp).toISOString();
  }

  // legacyId 作为幂等键：本地 id 合法时才带上
  if (rec.id && /^[A-Za-z0-9_-]{1,64}$/.test(String(rec.id))) {
    payload.legacyId = String(rec.id);
  }

  // 服务端签发的活动参与凭证（P1）：带上才可能被判定为「有效游戏使用」
  if (rec.sessionId) payload.sessionId = String(rec.sessionId).slice(0, 48);

  return payload;
}

/** 服务器记录 → 本地展示结构 */
function fromServerRecord(row) {
  const playedAt = row && row.playedAt ? new Date(row.playedAt) : new Date();
  const ts = playedAt.getTime();
  return {
    id: row.legacyId || row.id,
    serverId: row.id,
    activityId: row.activityId || '',
    activityTitle: row.activityTitle || '',
    date: toLocalDateString(playedAt),
    durationMinutes: typeof row.durationMinutes === 'number' ? row.durationMinutes : null,
    totalCount: typeof row.totalCount === 'number' ? row.totalCount : 1,
    mood: row.mood || '',
    coverImage: resolveAssetUrl(row.coverImage || ''),
    timestamp: ts
  };
}

function validateListPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return '响应不是对象';
  }
  if (!Array.isArray(payload.items)) return 'items 不是数组';
  if (typeof payload.total !== 'number') return 'total 不是数字';
  for (let i = 0; i < payload.items.length; i += 1) {
    const row = payload.items[i];
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') {
      return '第 ' + i + ' 条记录缺少 id';
    }
  }
  return null;
}

/** 拉取一页记录（不自动翻页） */
function fetchRecords(options) {
  const opts = options || {};
  const page = opts.page || 1;
  const pageSize = opts.pageSize || DEFAULT_PAGE_SIZE;
  const params = ['page=' + page, 'pageSize=' + pageSize];
  if (opts.dateFrom) params.push('dateFrom=' + encodeURIComponent(opts.dateFrom));
  if (opts.dateTo) params.push('dateTo=' + encodeURIComponent(opts.dateTo));

  return userRequest({
    path: API_PREFIX + '/records?' + params.join('&'),
    method: 'GET'
  }).then(function (res) {
    if (!res.ok) return { ok: false, data: null, error: res.error };
    const reason = validateListPayload(res.data);
    if (reason) {
      return { ok: false, data: null, error: { type: 'json', message: '响应结构异常：' + reason } };
    }
    const items = res.data.items.map(fromServerRecord);
    return {
      ok: true,
      data: { items: items, total: res.data.total, page: res.data.page || page },
      error: null
    };
  });
}

/**
 * 拉取全部历史记录（逐页拉取，最多 MAX_PAGES 页）
 * 任一页失败即整体失败，不返回半截数据冒充完整列表
 */
function fetchAllRecords() {
  return fetchRecords({ page: 1, pageSize: DEFAULT_PAGE_SIZE }).then(function (first) {
    if (!first.ok) return first;
    const total = first.data.total;
    const pages = Math.min(Math.ceil(total / DEFAULT_PAGE_SIZE), MAX_PAGES);
    if (pages <= 1) {
      return { ok: true, data: { items: first.data.items, total: total }, error: null };
    }

    const tasks = [];
    for (let p = 2; p <= pages; p += 1) {
      tasks.push(fetchRecords({ page: p, pageSize: DEFAULT_PAGE_SIZE }));
    }
    return Promise.all(tasks).then(function (results) {
      const items = first.data.items.slice();
      for (let i = 0; i < results.length; i += 1) {
        if (!results[i].ok) return { ok: false, data: null, error: results[i].error };
        items.push.apply(items, results[i].data.items);
      }
      return { ok: true, data: { items: items, total: total }, error: null };
    });
  });
}

/** 上传一条本地足迹（幂等：同一 legacyId 重复提交服务器只保留一条） */
function createRecord(record) {
  if (!record || !record.activityTitle) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '记录内容不完整' }
    });
  }
  return userRequest({
    path: API_PREFIX + '/records',
    method: 'POST',
    data: toServerPayload(record),
    retry: 0
  }).then(function (res) {
    if (!res.ok) return { ok: false, data: null, error: res.error };
    const body = res.data || {};
    return {
      ok: true,
      data: {
        record: body.record ? fromServerRecord(body.record) : null,
        duplicated: body.duplicated === true,
        // 服务端判定：是否满足有效游戏使用（带凭证且停留时长达标）
        verified: body.verified === true
      },
      error: null
    };
  });
}

/**
 * 申请活动参与凭证（P1）
 * 用户点开活动/开始陪玩时调用；失败不影响活动浏览，只是这条打卡不会被算作有效使用。
 */
function createActivitySession(activityId) {
  if (!activityId) {
    return Promise.resolve({ ok: false, data: null, error: { type: 'invalid', message: '缺少活动 ID' } });
  }
  return userRequest({
    path: API_PREFIX + '/activity-sessions',
    method: 'POST',
    data: { activityId: String(activityId).slice(0, 16) },
    retry: 0
  }).then(function (res) {
    if (!res.ok) return { ok: false, data: null, error: res.error };
    const body = res.data || {};
    if (!body.sessionId) {
      return { ok: false, data: null, error: { type: 'json', message: '凭证响应缺少 sessionId' } };
    }
    return {
      ok: true,
      data: {
        sessionId: String(body.sessionId),
        activityId: String(body.activityId || activityId),
        minSeconds: typeof body.minSeconds === 'number' ? body.minSeconds : 0,
        expiresAt: body.expiresAt || null,
        reused: body.reused === true
      },
      error: null
    };
  });
}

/** 这些错误属于「再试也没用」，批量迁移时直接停下，保留本地记录等下次 */
function isFatalSyncError(error) {
  const err = error || {};
  return (
    err.type === 'network' ||
    err.type === 'timeout' ||
    err.type === 'auth' ||
    err.type === 'auth-unavailable' ||
    err.type === 'disabled' ||
    err.type === 'server'
  );
}

/**
 * 游客期本地足迹批量迁移（P2）
 *
 *   - 先拉云端全量，算出「云端没有的」本地记录，只上传这部分
 *   - legacyId = 本地 id：并发/重复登录也不会产生重复记录
 *   - 逐条顺序上传，遇到网络/登录类错误立即停止，剩余记录保留在本地等下次重试
 *   - 其它账号留下的本地记录（syncOwner 不同）不上传，避免把别人数据迁到自己账号
 *
 * @param {{records?: Array, ownerKey?: string, onUploaded?: Function}} options
 */
function uploadLocalFootprints(options) {
  const opts = options || {};
  const records = Array.isArray(opts.records) ? opts.records : [];
  const ownerKey = opts.ownerKey ? String(opts.ownerKey) : '';

  if (records.length === 0) {
    return Promise.resolve({ ok: true, uploaded: 0, failed: 0, skipped: 0, total: 0, stopped: false });
  }

  return fetchAllRecords().then(function (cloud) {
    if (!cloud || !cloud.ok) {
      return {
        ok: false,
        uploaded: 0,
        failed: 0,
        skipped: 0,
        total: records.length,
        stopped: false,
        error: (cloud && cloud.error) || { type: 'unknown', message: '云端记录拉取失败' }
      };
    }

    const known = {};
    cloud.data.items.forEach(function (item) {
      if (item && item.id) known[String(item.id)] = true;
    });

    const pending = records.filter(function (record) {
      if (!record || !record.id || !record.activityTitle) return false;
      if (known[String(record.id)]) return false;
      // 已是别的账号同步过的本地记录：不上传，避免跨账号串数据
      if (record.syncOwner && ownerKey && String(record.syncOwner) !== ownerKey) return false;
      return true;
    });

    let uploaded = 0;
    let failed = 0;
    let stopped = false;
    let chain = Promise.resolve();

    pending.forEach(function (record) {
      chain = chain.then(function () {
        if (stopped) {
          failed += 1;
          return undefined;
        }
        return createRecord(record).then(function (res) {
          if (res && res.ok) {
            uploaded += 1;
            if (typeof opts.onUploaded === 'function') opts.onUploaded(record, res);
            return;
          }
          failed += 1;
          if (isFatalSyncError(res && res.error)) stopped = true;
        });
      });
    });

    return chain.then(function () {
      return {
        ok: failed === 0,
        uploaded: uploaded,
        failed: failed,
        skipped: records.length - pending.length,
        total: records.length,
        stopped: stopped
      };
    });
  });
}

module.exports = {
  fetchRecords,
  fetchAllRecords,
  createRecord,
  createActivitySession,
  uploadLocalFootprints,
  toServerPayload,
  fromServerRecord
};
