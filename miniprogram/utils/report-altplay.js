/**
 * 「下次可以试试」白名单文案（P1，人工逐条确认）
 *
 * 设计前提（对应 P1 实施命令 二-1）：
 *   - 不使用任何通用正则对全部活动批量清洗 alternativePlay；
 *   - 不直接展示未经确认的 alternativePlay 原文；
 *   - 仅对 data/activities.js 中 reviewStatus === 'approved' 的 8 条逐条人工核对；
 *   - 白名单是硬编码常量：后续新增活动、审核状态变化都不会自动进入白名单；
 *   - 未命中白名单 → 返回 null，调用方必须隐藏整个模块；
 *   - 不修改原始活动数据（本文件只读不写）。
 *
 * 逐条核对结论（核对日期 2026-12-01，基线 activities.js SHA-256 4fbe3836…）：
 *
 *   act-01 纳入。原文含「简单版 / 进阶版 / 替代材料」三段，无内部编审备注、
 *          无活动 ID 引用、无月龄。定稿取简单版原句 + 括号内安全前提 +
 *          「不使用塑料袋或细长松散的布条」原句；进阶版与「30厘米」尺寸细节未纳入。
 *   act-04 纳入。原文无编审备注、无 ID、无月龄。定稿取简单版原句 +
 *          「不使用手机前置摄像头或电子屏幕，避免近距离用眼」安全句。
 *   act-05 隐藏。原文含内部编审备注「与 act-31 的区别：本条藏的是"物体"…」，
 *          属于内部活动 ID 与编审结论。按「无法确认的活动不展示」整条排除，
 *          不做剥离式清洗（剥离等于自动清洗，与本次要求冲突）。
 *   act-07 纳入。原文无编审备注、无 ID、无月龄。定稿取简单版原句 +
 *          「勺子须为软头、无毛刺」安全限定句。
 *   act-09 纳入。原文全句「可以结合夸张的唇形和手势。」无编审备注、无 ID、
 *          无月龄、无风险内容；该条 alternativePlay 本身无额外安全限定语，
 *          安全要求见同活动 safetyReminder，本模块不重复展示。
 *   act-11 纳入。原文全句保留「须无外露电池盖、无小零件」安全前提，
 *          无编审备注、无 ID、无月龄。
 *   act-16 纳入。原文全句保留「整块无小零件」安全前提，无编审备注、无 ID、无月龄。
 *          「4厘米」是材料尺寸，不是月龄描述。
 *   act-20 纳入。原文全句「家长可以用手轻轻托住宝宝脚底作为支撑助力。」，
 *          无编审备注、无 ID、无月龄、无风险内容。
 *
 * 其余 192 条：reviewStatus !== 'approved'，按规则不进入白名单、不逐条展开、不展示。
 *
 * 每条 sourceQuote 保留 activities.js 中的 alternativePlay 原文全文，
 * 便于验收时逐字比对定稿文案是否只做了「选句」而未引入新事实。
 */

/** 本地已标记 approved 的 8 条 ID（仅用于核对覆盖，不参与展示逻辑） */
var APPROVED_IDS = [
  'act-01', 'act-04', 'act-05', 'act-07',
  'act-09', 'act-11', 'act-16', 'act-20'
];

var WHITELIST = {
  'act-01': {
    text: '成人手持一张纸条轻摇，只引导宝宝转头看、听声源，不要求触碰；成人手持、不盖脸、无脱线、可水洗，不使用塑料袋或细长松散的布条。',
    sourceQuote: '简单版：成人手持一张纸条轻摇，只引导宝宝转头看、听声源，不要求触碰；进阶版：成人手持纸条，鼓励宝宝伸手轻触纸条下端感受沙沙声，触碰后立即收回。替代材料可用边长约30厘米的大号纯棉手帕（成人手持、不盖脸、无脱线、可水洗），不使用塑料袋或细长松散的布条。',
    reviewNote: '无编审备注 / 无活动 ID / 无月龄；保留成人手持、不盖脸、不使用塑料袋或细长松散的布条等安全前提。'
  },
  'act-04': {
    text: '家长只做微笑一种表情，反复几次让宝宝模仿；不使用手机前置摄像头或电子屏幕，避免近距离用眼。',
    sourceQuote: '简单版：家长只做微笑一种表情，反复几次让宝宝模仿；进阶版：依次做微笑、睁大眼睛、吐舌头三种表情，每种停留数秒等待宝宝回应。替代方式改为家长面对宝宝直接做表情模仿，不使用手机前置摄像头或电子屏幕，避免近距离用眼。',
    reviewNote: '无编审备注 / 无活动 ID / 无月龄；保留不使用电子屏幕、避免近距离用眼的安全前提。'
  },
  'act-07': {
    text: '只用徒手拍打盆面，不拿勺，节奏慢；勺子须为软头、无毛刺。',
    sourceQuote: '简单版：只用徒手拍打盆面，不拿勺，节奏慢；进阶版：家长拍快慢两种节奏让宝宝跟随，或改用空纸盒、塑料饭盒发出不同音色。勺子须为软头、无毛刺。',
    reviewNote: '无编审备注 / 无活动 ID / 无月龄；保留勺子须软头、无毛刺的安全限定。'
  },
  'act-09': {
    text: '可以结合夸张的唇形和手势。',
    sourceQuote: '可以结合夸张的唇形和手势。',
    reviewNote: '原文全句照录；无编审备注 / 无活动 ID / 无月龄 / 无风险内容。该条无额外安全限定语，安全要求见 safetyReminder。'
  },
  'act-11': {
    text: '使用带有发声按键的婴儿布书（须无外露电池盖、无小零件）；或改用家长直接做拟声互动。',
    sourceQuote: '使用带有发声按键的婴儿布书（须无外露电池盖、无小零件）；或改用家长直接做拟声互动。',
    reviewNote: '原文全句照录；无编审备注 / 无活动 ID / 无月龄；保留须无外露电池盖、无小零件的安全前提。'
  },
  'act-16': {
    text: '用边长大于4厘米、整块无小零件的无毒塑料小盒子替代积木。',
    sourceQuote: '用边长大于4厘米、整块无小零件的无毒塑料小盒子替代积木。',
    reviewNote: '原文全句照录；无编审备注 / 无活动 ID / 无月龄；保留整块无小零件、无毒的安全前提。「4厘米」为材料尺寸。'
  },
  'act-20': {
    text: '家长可以用手轻轻托住宝宝脚底作为支撑助力。',
    sourceQuote: '家长可以用手轻轻托住宝宝脚底作为支撑助力。',
    reviewNote: '原文全句照录；无编审备注 / 无活动 ID / 无月龄 / 无风险内容。'
  }
};

/** 逐条检查后明确排除的活动（报告与测试用） */
var EXCLUDED = {
  'act-05': 'alternativePlay 混入内部编审备注与内部活动 ID（"与 act-31 的区别…"），按「无法确认的活动不展示」整条排除，不做剥离式清洗。'
};

/**
 * 取白名单条目。
 * @returns {{text:string, sourceQuote:string, reviewNote:string}|null} 未命中返回 null
 */
function getAltPlay(activityId) {
  if (!activityId) return null;
  var id = String(activityId);
  return Object.prototype.hasOwnProperty.call(WHITELIST, id) ? WHITELIST[id] : null;
}

/** 取展示文案；未命中返回空串，调用方据此隐藏模块 */
function getWhitelistedText(activityId) {
  var item = getAltPlay(activityId);
  return item ? item.text : '';
}

module.exports = {
  APPROVED_IDS: APPROVED_IDS,
  WHITELIST: WHITELIST,
  EXCLUDED: EXCLUDED,
  getAltPlay: getAltPlay,
  getWhitelistedText: getWhitelistedText
};
