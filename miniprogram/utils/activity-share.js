/**
 * 活动分享「邀请好友一起玩同款活动」纯工具（2026-11-20）
 *
 * 职责（无副作用、无 wx 调用，便于自动化测试）：
 *   · buildActivitySharePath  构建落地路径：/pages/<page>?activityId=xxx&inviteCode=yyy
 *   · buildActivityShareContent 构建微信 onShareAppMessage 返回内容
 *   · parseShareQuery 从 onLoad options / getEnterOptionsSync().query 解析活动ID与邀请码
 *
 * 边界（严格复用现有邀请体系，不新建第二套）：
 *   · 邀请码 = 现有 /invite/info 返回的本人邀请码，无码时分享仍可用（游客/未登录）
 *   · 落地页由调用方传入（分享来源页 index 或 vault），二者都能按 activityId 打开详情弹窗
 *   · 暂存与绑定分别由 invite-store / invite-flow 负责，本模块只做字符串与结构处理
 */

function safeString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * 构建分享落地路径。参数顺序固定：activityId 在前、inviteCode 在后，便于核对。
 * @param {string} activityId 活动 ID（可为空）
 * @param {string} inviteCode 分享人本人邀请码（可为空：游客分享不带码）
 * @param {string} landingPage 落地页路由，默认今日推荐
 */
function buildActivitySharePath(activityId, inviteCode, landingPage) {
  const page = safeString(landingPage) || '/pages/index/index';
  const params = [];
  const id = safeString(activityId);
  const code = safeString(inviteCode);
  if (id) params.push('activityId=' + encodeURIComponent(id));
  if (code) params.push('inviteCode=' + encodeURIComponent(code));
  return page + (params.length ? '?' + params.join('&') : '');
}

/**
 * 构建 onShareAppMessage 的返回内容。
 * 分享文案含活动名称，封面作为 imageUrl（若当前环境/素材不支持，微信自动用默认截图，
 * 不影响分享本身）。
 * @param {{activityId?:string, title?:string, activityTitle?:string, coverImage?:string}} activity
 * @param {string} inviteCode
 * @param {string} landingPage
 */
function buildActivityShareContent(activity, inviteCode, landingPage) {
  const act = activity || {};
  const name = safeString(act.cleanTitle || act.title || act.activityTitle || '');
  const title = name
    ? '来和我一起玩「' + name + '」！送你 3 天玩伴会员，一起解锁适龄亲子玩法'
    : '送你 3 天玩伴会员，一起解锁适龄亲子陪玩玩法';
  const content = {
    title: title,
    path: buildActivitySharePath(act.activityId || act.id, inviteCode, landingPage),
  };
  const cover = safeString(act.coverImage);
  if (cover) content.imageUrl = cover;
  return content;
}

/**
 * 解析分享落地参数（冷启动 onLoad options 与热启动 getEnterOptionsSync().query 同结构）。
 * 只做取值与字符串化，不校验邀请码格式（由 invite-store.stageCode 统一校验并丢弃非法码）。
 * @returns {{activityId:string, inviteCode:string}}
 */
function parseShareQuery(query) {
  const q = query || {};
  return {
    activityId: safeString(q.activityId),
    inviteCode: safeString(q.inviteCode),
  };
}

module.exports = {
  buildActivitySharePath,
  buildActivityShareContent,
  parseShareQuery,
};
