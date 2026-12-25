/**
 * 小报内容模型拼装（P1 纯本地；P2 仅通过 withGrowthNote 替换陪伴小记字段）
 *
 * 边界（对应 P1 实施命令 二-2 / 二-4）：
 *   - 所有文案本地拼装，模块标题为「陪伴小记」，不出现 AI 生成 / AI 分析等表述；
 *   - 陪伴小记只使用已有活动名称、活动类别与「这条足迹存在」这个事实，
 *     不推断宝宝已经掌握任何能力，不虚构动作、反应、情绪、语言、成长表现；
 *   - 家长未填观察时，不生成任何看似真实的宝宝行为描述（其实任何情况都不生成）；
 *   - 观察原文单独存放，绝不混进陪伴小记；
 *   - 不展示宝宝月龄，不把当前月龄当作历史月龄；
 *   - 分享内容固定，不含照片 / 观察 / 昵称 / 成长记录 / 活动 ID。
 */

var activityApi = require('./activity-api');
var profileStore = require('./profile-store');
var reportAltplay = require('./report-altplay');
var activityCover = require('./activity-cover');

/** 陪伴小记：3 条确定性模板，只用活动名与类别，不描述宝宝 */
var COMPANION_NOTES = [
  '这次你们一起玩了「{title}」。不用急着看到什么结果，一起待一会儿就好。',
  '「{title}」是一次{category}的小陪伴。跟着当下的节奏来，想停就停。',
  '这次记录了「{title}」。想再来一次就再来一次，随时都可以。'
];

/** 关联不到活动时的陪伴小记：连活动名都不引用 */
var COMPANION_NOTE_NO_ACTIVITY = '这次你们一起待了一会儿。这段没有任务的相处，本身就是陪伴。';

/** 标题中禁止出现的断言词（本地模板也必须遵守） */
var FORBIDDEN_TITLE_WORDS = ['最', '第一次', '里程碑', '突破', '进步', '学会', '掌握', '达标', '发育'];

/**
 * 分享卡片：固定文案 + 固定本地插画 + 落首页。
 * 显式指定 imageUrl 是为了避免微信默认使用「页面截图」，
 * 把页面上用户选择的宝宝照片带进分享卡片。
 */
var SHARE_TITLE = '一起陪宝宝玩一会儿';
var SHARE_PATH = '/pages/index/index';
var SHARE_IMAGE = '/assets/activities/paper_sound_detail.png';

function buildShareContent() {
  return { title: SHARE_TITLE, path: SHARE_PATH, imageUrl: SHARE_IMAGE };
}

function safeString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/** 按字数截断，超长补省略号（不缩字号） */
function truncate(text, max) {
  var s = safeString(text);
  if (!max || s.length <= max) return s;
  return s.slice(0, max) + '…';
}

/** 只把 YYYY-MM-DD 或时间戳格式化为「M月D日」，不生成"第N天/连续N天" */
function formatDate(dateStr, timestamp) {
  var raw = safeString(dateStr);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    var parts = raw.split('-');
    return Number(parts[1]) + '月' + Number(parts[2]) + '日';
  }
  var ts = Number(timestamp);
  if (ts > 0) {
    var d = new Date(ts);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }
  return '';
}

/**
 * 本地标题：只用档案昵称（可空）+ 固定后缀。
 * 昵称只用于本地渲染，绝不进入分享内容与任何网络请求。
 */
function buildTitle(profileName) {
  var name = safeString(profileName);
  var base = name ? name + '的陪伴小报' : '陪伴小报';
  return truncate(base, 16);
}

/** 确定性选模板：同一活动恒得同一条，便于回归 */
function pickCompanionNote(activityTitle, category, hasActivity) {
  if (!hasActivity || !safeString(activityTitle)) return COMPANION_NOTE_NO_ACTIVITY;
  var title = truncate(safeString(activityTitle), 32);
  var cat = safeString(category);
  var index = 0;
  var seed = safeString(activityTitle) + '|' + cat;
  for (var i = 0; i < seed.length; i += 1) index += seed.charCodeAt(i);
  if (!cat) {
    // 没有类别时只用不含 {category} 占位的模板
    index = index % 2 === 0 ? 0 : 2;
  } else {
    index = index % COMPANION_NOTES.length;
  }
  return COMPANION_NOTES[index]
    .replace('{title}', title)
    .replace('{category}', cat);
}

/**
 * 由一条真实足迹记录构建小报模型。
 * @param {object} record 来自 utils/storage.js getFootprintsForScope() 的原始记录（只读）
 * @param {string} observation 家长观察原文（可空）
 * @param {{profileName?:string}} [options]
 */
function buildReportModel(record, observation, options) {
  if (!record || !record.id) return { ok: false, reason: 'record-missing' };

  var opts = options || {};
  var lookup = activityApi.findLocalById(record.activityId);
  var hasActivity = !!lookup;
  var isApproved = !!lookup && lookup.reviewStatus === 'approved';

  // 活动回顾：关联成功用活动库标题；失败只显示历史记录原始活动标题
  var activityTitle = hasActivity
    ? safeString(lookup.title)
    : (safeString(record.activityTitle) || '陪伴记录');

  // 未审核活动：只显示标题，不展示 subtitle / category（含未审的适龄与设计说明）
  var subtitle = isApproved ? truncate(safeString(lookup.subtitle), 52) : '';
  var category = isApproved ? safeString(lookup.category) : '';

  // 下次玩法：只认白名单；未命中（含全部未审核活动）返回空串 → 隐藏模块
  var altPlayText = isApproved ? reportAltplay.getWhitelistedText(lookup.id) : '';

  // 默认图只用活动插画映射；历史足迹里的实拍临时路径不复用（可能已失效）
  var coverUrl = '';
  try {
    coverUrl = activityCover.resolveCoverUrl({
      id: hasActivity ? lookup.id : safeString(record.activityId),
      title: activityTitle,
      coverImage: hasActivity ? lookup.coverImage : ''
    }) || '';
  } catch (e) {
    coverUrl = '';
  }

  var profileName = opts.profileName !== undefined
    ? safeString(opts.profileName)
    : (function () {
      try {
        var p = profileStore.getProfile();
        return p ? safeString(p.name) : '';
      } catch (e) {
        return '';
      }
    })();

  return {
    ok: true,
    fid: String(record.id),
    dateText: formatDate(record.date, record.timestamp),
    title: buildTitle(profileName),
    profileName: profileName,
    activityTitle: truncate(activityTitle, 32),
    activityInitial: (activityTitle || '陪').charAt(0),
    subtitle: subtitle,
    category: category,
    coverUrl: coverUrl,
    hasActivity: hasActivity,
    isApproved: isApproved,
    activityId: hasActivity ? String(lookup.id) : safeString(record.activityId),
    observation: safeString(observation),
    companionNote: pickCompanionNote(activityTitle, category, hasActivity),
    altPlayText: altPlayText,
    share: buildShareContent()
  };
}

/** P2：仅替换陪伴小记一个字段，其余本地模型与分享内容原样保留。 */
function withGrowthNote(model, growthNote) {
  if (!model || !model.ok || !safeString(growthNote)) return model;
  var next = Object.assign({}, model);
  next.companionNote = truncate(growthNote, 120);
  return next;
}

/** 供测试与自检：陪伴小记是否含禁止的宝宝行为/能力断言词 */
var FORBIDDEN_NOTE_WORDS = [
  '宝宝学会', '宝宝已经', '宝宝掌握', '宝宝能', '宝宝会了', '进步', '达标',
  '发育', '里程碑', '第一次', '突破', '训练成果', 'AI', '智能分析', '分析结果'
];

function containsForbiddenAssertion(text) {
  var s = safeString(text);
  for (var i = 0; i < FORBIDDEN_NOTE_WORDS.length; i += 1) {
    if (s.indexOf(FORBIDDEN_NOTE_WORDS[i]) >= 0) return true;
  }
  return false;
}

module.exports = {
  COMPANION_NOTES: COMPANION_NOTES,
  COMPANION_NOTE_NO_ACTIVITY: COMPANION_NOTE_NO_ACTIVITY,
  FORBIDDEN_TITLE_WORDS: FORBIDDEN_TITLE_WORDS,
  SHARE_TITLE: SHARE_TITLE,
  SHARE_PATH: SHARE_PATH,
  SHARE_IMAGE: SHARE_IMAGE,
  buildShareContent: buildShareContent,
  buildReportModel: buildReportModel,
  withGrowthNote: withGrowthNote,
  buildTitle: buildTitle,
  pickCompanionNote: pickCompanionNote,
  formatDate: formatDate,
  truncate: truncate,
  containsForbiddenAssertion: containsForbiddenAssertion
};
