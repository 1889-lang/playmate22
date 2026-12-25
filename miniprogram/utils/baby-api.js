/**
 * 宝宝档案数据访问层（需要用户身份）
 *
 * 后端接口（backend/src/routes/public/baby.ts）：
 *   GET /api/public/baby → { baby: { id, nickname, birthday, createdAt, updatedAt } | null }
 *   PUT /api/public/baby → body { nickname?, birthday? } → { baby }
 *
 * 字段映射说明：
 *   - 服务器只存 nickname / birthday（数据模型无月龄字段，且禁止由生日反推）
 *   - 本地 baby_profile.currentMonths（月龄）仅存本地，不上传、不伪造
 */
const { API_PREFIX } = require('../config/env');
const { userRequest } = require('./user-request');

function fetchBaby() {
  // 浏览类只读：游客态短路，绝不为了"恢复档案"而静默拉起微信登录。
  return userRequest({
    path: API_PREFIX + '/baby',
    method: 'GET',
    requireExistingLogin: true,
  }).then(function (res) {
    if (!res.ok) return { ok: false, data: null, error: res.error };
    const body = res.data || {};
    const baby = body.baby && typeof body.baby === 'object' ? body.baby : null;
    return { ok: true, data: { baby: baby }, error: null };
  });
}

/**
 * 保存档案（只提交传入的字段，未传字段服务器保持原值）
 * @param {{nickname?: string|null, birthday?: string|null}} patch
 */
function saveBaby(patch) {
  const payload = {};
  if (!patch || typeof patch !== 'object') {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '档案参数非法' },
    });
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'nickname')) {
    const raw = patch.nickname === undefined || patch.nickname === null ? '' : String(patch.nickname);
    const trimmed = raw.trim().slice(0, 32);
    // 空昵称按"清空"提交 null，与后端语义一致；不做本地臆造默认名
    payload.nickname = trimmed === '' ? null : trimmed;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'birthday')) {
    payload.birthday = patch.birthday || null;
  }
  if (Object.keys(payload).length === 0) {
    return Promise.resolve({
      ok: false,
      data: null,
      error: { type: 'invalid', message: '没有需要保存的字段' },
    });
  }

  return userRequest({
    path: API_PREFIX + '/baby',
    method: 'PUT',
    data: payload,
    retry: 0,
    requireExistingLogin: true,
  }).then(function (res) {
    if (!res.ok) return { ok: false, data: null, error: res.error };
    const body = res.data || {};
    return { ok: true, data: { baby: body.baby || null }, error: null };
  });
}

module.exports = {
  fetchBaby,
  saveBaby,
};
