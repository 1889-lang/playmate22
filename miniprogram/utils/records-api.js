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
const accountScope = require('./account-scope');
const auth = require('./auth');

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

/**
 * 取本地记录的真实完成时间
 *
 * 优先级：
 *   1. timestamp：完成陪伴时写入的 Date.now() 毫秒，是真实完成时刻；历史记录也带这个字段，
 *      直接沿用即可保留原时间，重复提交也不会漂移
 *   2. date：只有本地日历日、没有 timestamp 的旧记录。取当地 00:00 是兼容方案——不编造
 *      一个具体时刻，不会写成未来时间，转回本地日期仍是原日，北京时间自然日归并也不变
 *   3. 当前时间：仅当上面两者都缺失或非法时兜底
 */
function resolveCompletedAt(rec) {
  const raw = rec && rec.timestamp;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const fromTimestamp = new Date(raw);
    if (!Number.isNaN(fromTimestamp.getTime())) return fromTimestamp;
  }

  const dateStr = rec && rec.date;
  if (typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const parts = dateStr.split('-').map(Number);
    const fromDate = new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
    // 防止 2026-02-30 这类非法日期被 JS 自动滚动到 3 月 2 日
    if (!Number.isNaN(fromDate.getTime()) && toLocalDateString(fromDate) === dateStr) {
      return fromDate;
    }
  }

  return new Date();
}

/**
 * 本地记录 → 服务器请求体
 *
 * @param {object} record
 * @param {{verifyOnly?: boolean}} [options]
 *   verifyOnly=true（未授权完整足迹云端保存时）：只上传邀请核验所需的最少字段——
 *     activityTitle / activityId / playedAt / durationSeconds / legacyId / sessionId。
 *     durationSeconds 是服务端判定「有效参与」的必需数据（时长达标），必须保留；
 *     不上传 mood / coverImage / totalCount / durationMinutes 等完整足迹体验字段。
 *     服务端仍会写一条最小打卡记录，新人资格、凭证消费、邀请进度逻辑完全不变。
 */
function toServerPayload(record, options) {
  const rec = record || {};
  const opts = options || {};
  const verifyOnly = opts.verifyOnly === true;
  const payload = {
    activityTitle: String(rec.activityTitle || '陪玩活动').slice(0, 120),
  };

  if (rec.activityId) payload.activityId = String(rec.activityId).slice(0, 16);
  // 本次计时秒数：服务端判定「有效参与」必需（停留达到活动设计下限），必须带上
  if (typeof rec.durationSeconds === 'number' && rec.durationSeconds >= 0) {
    payload.elapsedSeconds = Math.floor(rec.durationSeconds);
  }
  if (!verifyOnly) {
    // 以下为完整足迹体验字段：仅在用户明确授权云端保存后上传
    if (typeof rec.durationMinutes === 'number') payload.durationMinutes = rec.durationMinutes;
    if (typeof rec.totalCount === 'number') payload.totalCount = rec.totalCount;
    if (rec.mood) payload.mood = String(rec.mood).slice(0, 64);
    if (rec.coverImage) payload.coverImage = String(rec.coverImage).slice(0, 255);
  }

  // 打卡时间：真实完成时刻（timestamp）优先；旧记录只有 date 时取当地零点；都非法才用当前时间
  payload.playedAt = resolveCompletedAt(rec).toISOString();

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

  // 足迹列表拉取只用于展示：游客态短路，绝不为了"同步足迹"而静默拉起微信登录。
  return userRequest({
    path: API_PREFIX + '/records?' + params.join('&'),
    method: 'GET',
    requireExistingLogin: true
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

/**
 * 上传一条本地足迹（幂等：同一 legacyId 重复提交服务器只保留一条）
 * @param {object} record
 * @param {{verifyOnly?: boolean}} [options] verifyOnly=true 时仅上传邀请核验必需字段
 */
function createRecord(record, options) {
  if (!record || !record.activityTitle) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '记录内容不完整' }
    });
  }
  // 未登录（或登录态不可识别）时不允许发起任何写入：本地数据保持在本机
  const session = auth.getSession();
  if (!session || !session.loggedIn) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'auth', message: '未登录，记录仅保存在本机' }
    });
  }
  return userRequest({
    path: API_PREFIX + '/records',
    method: 'POST',
    data: toServerPayload(record, options),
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
 *
 * 只在用户真正点击「开始陪伴」时调用；失败不影响活动浏览。
 *
 * fresh=true（开始陪伴必带）：
 *   服务端必须签发**全新**凭证，不复用之前未消费的凭证。
 *   旧行为（复用 2 小时内未消费凭证）会让「之前只浏览过、现在才开始」的
 *   陪伴时长按首次打开时间计算，产生 100 分钟这类虚假时长。
 *
 * @param {string} activityId
 * @param {{fresh?: boolean}} [options]
 */
function createActivitySession(activityId, options) {
  if (!activityId) {
    return Promise.resolve({ ok: false, data: null, error: { type: 'invalid', message: '缺少活动 ID' } });
  }
  const opts = options || {};
  const payload = { activityId: String(activityId).slice(0, 16) };
  if (opts.fresh === true) payload.fresh = true;

  // 游客规则（2026-11-18）：服务端活动凭证依赖用户身份，游客态不申请、更不为此静默登录。
  // requireExistingLogin=true 时 user-request 在本地无有效登录态会直接短路返回 {ok:false}，
  // 不会调用 wx.login，也不发出注定失败的请求。游客仍可本地计时、本地保存足迹；
  // 已登录用户此选项不影响原有凭证申请与有效打卡核验链路。
  return userRequest({
    path: API_PREFIX + '/activity-sessions',
    method: 'POST',
    data: payload,
    retry: 0,
    requireExistingLogin: true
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
 * 本地足迹批量上传（只上传"归属明确等于当前账号"的记录）
 *
 * 跨账号安全规则（2026-11-18）：
 *   - 未登录 / guest 分区：一条都不上传，直接返回 skipped
 *   - record.ownerKey 必须等于当前账号分区，缺省（旧记录）、'guest'、其他账号一律不上传
 *   - 已由其他账号同步过的记录同样跳过
 *   - 跳过的记录原样保留在本地，绝不删除、不改归属
 *   - legacyId = 本地 id：并发/重复登录也不会产生重复记录
 *   - 逐条顺序上传，遇到网络/登录类错误立即停止，剩余记录保留在本地等下次重试
 *
 * @param {{records?: Array, scope?: string, ownerKey?: string, onUploaded?: Function}} options
 */
function uploadLocalFootprints(options) {
  const opts = options || {};
  const records = Array.isArray(opts.records) ? opts.records : [];
  const scope = opts.scope
    ? String(opts.scope)
    : (opts.ownerKey ? accountScope.toScope(opts.ownerKey) : accountScope.getScope());

  if (records.length === 0) {
    return Promise.resolve({ ok: true, uploaded: 0, failed: 0, skipped: 0, unattributed: 0, total: 0, stopped: false });
  }

  // 游客 / 登录态不可识别：本地足迹属于本机，不自动归到任何账号名下
  if (accountScope.isGuestScope(scope)) {
    return Promise.resolve({
      ok: false,
      uploaded: 0,
      failed: 0,
      skipped: records.length,
      unattributed: countUnattributed(records),
      total: records.length,
      stopped: false,
      error: { type: 'auth', message: '未登录，本地足迹不会上传' }
    });
  }

  return fetchAllRecords().then(function (cloud) {
    if (!cloud || !cloud.ok) {
      return {
        ok: false,
        uploaded: 0,
        failed: 0,
        skipped: 0,
        unattributed: countUnattributed(records),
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
      // 归属必须明确属于当前账号：旧记录（无 ownerKey）与游客记录都不上传
      if (!record.ownerKey || String(record.ownerKey) !== scope) return false;
      // 已是别的账号同步过的本地记录：不上传，避免跨账号串数据
      if (record.syncOwner && String(record.syncOwner) !== scope) return false;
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
        unattributed: countUnattributed(records),
        total: records.length,
        stopped: stopped
      };
    });
  });
}

/** 归属未知的旧记录数量（只统计，不修改） */
function countUnattributed(records) {
  return (records || []).filter(function (record) {
    return record && !record.ownerKey;
  }).length;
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
