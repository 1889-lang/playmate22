/**
 * act-13 / act-18 本地候选内容安全修订定向测试
 *
 * 覆盖范围仅限 miniprogram/data/activities.js 中两条活动：
 *   - act-13：不得把丝带、绳子、线状物或小物件固定/系到宝宝身上；
 *   - act-18：不得握住、牵拉或替宝宝完成拍手动作，须尊重自主回应。
 *
 * 本测试不读取生产 API，不修改数据，也不覆盖其它活动。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const ACTIVITIES_PATH = path.join(ROOT, 'data/activities.js');

const DISPLAY_FIELDS = [
  'title',
  'subtitle',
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

function loadActivities() {
  const sandbox = { module: { exports: {} }, exports: {}, console };
  vm.runInNewContext(fs.readFileSync(ACTIVITIES_PATH, 'utf8'), sandbox, {
    filename: 'activities.js',
  });
  return sandbox.module.exports.INITIAL_ACTIVITIES;
}

function userText(activity) {
  return DISPLAY_FIELDS.map((key) => JSON.stringify(activity[key])).join('\n');
}

const activities = loadActivities();
const act13 = activities.find((item) => item.id === 'act-13');
const act18 = activities.find((item) => item.id === 'act-18');

test('活动库结构：仍为 200 条且 ID 连续，目标两条存在', () => {
  assert.equal(activities.length, 200);
  assert.ok(act13, 'act-13 必须存在');
  assert.ok(act18, 'act-18 必须存在');
  activities.forEach((item, index) => {
    assert.equal(item.id, 'act-' + String(index + 1).padStart(2, '0'));
  });
});

test('act-13：展示文案不含把丝带或小物件系到宝宝身上的危险操作', () => {
  const text = userText(act13);
  assert.ok(!/系在脚趾|脚趾上系|系上彩色小丝带|彩色小丝带吸引注意|绑在身体|绑在宝宝|系在宝宝/.test(text));
  assert.ok(!/丝带.*吸引注意/.test(text));
});

test('act-13：安全原则明确覆盖身体、手脚、衣物及可抓取范围', () => {
  const safety = act13.safetyReminder;
  assert.match(safety, /丝带、绳子、线状物或其他小物件/);
  assert.match(safety, /固定在宝宝身体、手脚或衣物上/);
  assert.match(safety, /不把/);
  assert.match(safety, /可抓取或可能缠绕的范围/);
  assert.match(safety, /成人全程在旁看护/);
  assert.match(act13.alternativePlay, /本活动无需彩色丝带等绳带、线状物或小配件/);
  assert.equal(JSON.stringify(act13.materials), JSON.stringify(['舒适的衣服与温暖的房间']));
});

test('act-18：展示文案不含成人握住或带动宝宝完成拍手的动作', () => {
  const text = userText(act18);
  assert.ok(!/握住宝宝|牵着宝宝|拉住宝宝|轻轻握住|两只小手|带着宝宝拍|一拍一拍地鼓掌|替宝宝完成动作/.test(text));
});

test('act-18：步骤改为示范、拍手歌、等待自主回应，且明确不强求', () => {
  assert.equal(act18.steps.length, 3);
  assert.match(act18.steps[0].description, /示范|拍手/);
  assert.match(act18.steps[1].description, /等待/);
  assert.match(act18.steps[1].description, /拍手歌/);
  assert.match(act18.steps[1].description, /没有回应也不强求/);
  assert.match(act18.steps[2].description, /回应/);
});

test('act-18：安全提醒明确禁止拉扯、固定手臂和强迫完成', () => {
  assert.match(act18.safetyReminder, /成人全程只做示范/);
  assert.match(act18.safetyReminder, /禁止拉扯、固定宝宝手臂或替宝宝拍手/);
  assert.match(act18.safetyReminder, /不强迫宝宝完成动作/);
  assert.match(act18.alternativePlay, /自由看或自由回应/);
  assert.match(act18.alternativePlay, /宝宝没有模仿也不强求/);
});

test('两条活动：用户展示文案不含内部编审备注或活动 ID 引用', () => {
  [act13, act18].forEach((activity) => {
    const text = userText(activity);
    assert.ok(!/act-\d+/.test(text), activity.id + ' 展示文案不得引用活动 ID');
    assert.ok(!/合并建议|待人工确认|并入|保留本ID|不直接删除|的区别/.test(text));
  });
});

test('两条活动：禁改业务字段保持原值，审核状态仍为待审', () => {
  assert.deepEqual(
    {
      id: act13.id,
      title: act13.title,
      ageRange: act13.ageRange,
      category: act13.category,
      isReviewed: act13.isReviewed,
      reviewStatus: act13.reviewStatus,
      isVip: act13.isVip,
      pricingType: act13.pricingType,
      pricingThemeId: act13.pricingThemeId,
    },
    {
      id: 'act-13',
      title: '认识我的小脚丫',
      ageRange: '7-9个月',
      category: '感官认知',
      isReviewed: false,
      reviewStatus: 'pending_safety_audit',
      isVip: undefined,
      pricingType: undefined,
      pricingThemeId: undefined,
    },
  );
  assert.deepEqual(
    {
      id: act18.id,
      title: act18.title,
      ageRange: act18.ageRange,
      category: act18.category,
      isReviewed: act18.isReviewed,
      reviewStatus: act18.reviewStatus,
      isVip: act18.isVip,
      pricingType: act18.pricingType,
      pricingThemeId: act18.pricingThemeId,
    },
    {
      id: 'act-18',
      title: '拍拍手回应',
      ageRange: '7-9个月',
      category: '社会情绪',
      isReviewed: false,
      reviewStatus: 'pending_safety_audit',
      isVip: undefined,
      pricingType: undefined,
      pricingThemeId: undefined,
    },
  );
});

test('分享卡片标题只取中性活动标题，不含危险动作或内部备注', () => {
  const shareModule = { module: { exports: {} }, exports: {}, console };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, 'utils/activity-share.js'), 'utf8'),
    shareModule,
    { filename: 'activity-share.js' }
  );
  const share = shareModule.module.exports;
  [act13, act18].forEach((activity) => {
    const content = share.buildActivityShareContent(activity, '', '/pages/index/index');
    assert.match(content.title, /来和我一起玩「.+」/);
    assert.ok(!/系|绑|丝带|握住|牵拉|合并建议|待人工确认|act-\d+/.test(content.title));
    assert.match(content.path, /activityId=act-(13|18)/);
  });
});
