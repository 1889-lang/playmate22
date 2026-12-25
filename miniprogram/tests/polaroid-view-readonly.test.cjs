/**
 * 成长足迹只读拍立得：移除底部按钮回归测试（不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/polaroid-view-readonly.test.cjs
 *
 * 覆盖验收 7 条：
 *   1) 查看模式底部不再有「保存图片到相册」「关闭」按钮，也不留空容器
 *   2) 右上角 × 仍绑定 handleClose，点击触发 close(mode=view)
 *   3) 多图左右切换（swiper + 前后按钮 + _goTo）保留
 *   4) 只读模式禁止换图（handleChoosePhoto 直接返回，不调 chooseMedia）
 *   5) 新建模式唯一「保存纪念卡」主按钮写记录并自动关闭，次要按钮已移除
 *   6) 保存方法 handleSavePoster 未被删除（无 UI 入口，供隐私披露一致）
 *   7) 相关样式类仍存在（新建模式在用），次要按钮样式已移除
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const WXML = fs.readFileSync(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.wxml'), 'utf8');
const WXSS = fs.readFileSync(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.wxss'), 'utf8');
const JS_SRC = fs.readFileSync(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js'), 'utf8');
const CALENDAR_WXML = fs.readFileSync(path.join(ROOT, 'pages/calendar/calendar.wxml'), 'utf8');
const INDEX_WXML = fs.readFileSync(path.join(ROOT, 'pages/index/index.wxml'), 'utf8');

/** 时长规则模块用 vm 加载（仓库根 package.json 为 ESM，.cjs 测试不能直接 require .js） */
function loadPlayDuration() {
  const mod = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(ROOT, 'utils/play-duration.js'), 'utf8'),
    { module: mod, exports: mod.exports, require: () => ({}), console, Number, Math, Array, Object },
    { filename: 'play-duration.js' }
  );
  return mod.exports;
}
const PLAY_DURATION = loadPlayDuration();

/** 按 mode 切成「查看模式块」与「新建模式块」，分开断言，避免只改了一边 */
function splitModeBlocks(source) {
  const viewKey = "{{mode === 'view'}}";
  const viewStart = source.indexOf(viewKey);
  assert.ok(viewStart > 0, 'WXML 应存在查看模式分支');
  const elseStart = source.indexOf('<block wx:else>', viewStart);
  assert.ok(elseStart > viewStart, 'WXML 应存在新建模式分支');
  // 新建分支内部还有 wx:for 的 <block>，不能按第一个 </block> 截断
  return {
    view: source.slice(viewStart, elseStart),
    create: source.slice(elseStart),
  };
}

/** 加载组件：Component() 捕获定义，wx 用最小桩 */
function loadComponent(wxStub) {
  let def = null;
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('play-duration') >= 0) return PLAY_DURATION;
      return { resolveCoverUrl: () => '' };
    },
    Component: (d) => {
      def = d;
    },
    wx: wxStub || {},
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
  };
  vm.runInNewContext(JS_SRC, sandbox, { filename: 'polaroid-modal.js' });

  const events = [];
  const instance = {
    data: JSON.parse(JSON.stringify(def.data)),
    events,
    setData(patch) {
      Object.assign(this.data, patch);
    },
    triggerEvent(name, detail) {
      events.push({ name, detail });
    },
    createSelectorQuery() {
      return { select: () => ({ fields: () => ({ exec: () => {} }) }) };
    },
  };
  Object.keys(def.methods).forEach((key) => {
    instance[key] = def.methods[key];
  });
  return { instance, def };
}

test('1. 查看模式底部按钮与容器已彻底移除', () => {
  const { view } = splitModeBlocks(WXML);

  assert.strictEqual(view.indexOf('bottom-actions'), -1, '查看模式不应再有底部操作容器（避免残留空白）');
  assert.strictEqual(view.indexOf('保存图片到相册'), -1, '查看模式不应再有保存到相册按钮');
  assert.strictEqual(view.indexOf('handleSavePoster'), -1, '查看模式不应再绑定保存事件');
  assert.strictEqual(view.indexOf('handleCancelView'), -1, '查看模式不应再绑定关闭按钮事件');
  assert.strictEqual(view.indexOf('close-text-btn'), -1, '查看模式不应再有文字关闭按钮');

  // 没有空壳容器：查看模式的末尾不再是 flex 容器
  assert.strictEqual(view.indexOf('primary-save-btn'), -1);
});

test('2. 右上角 × 保留并触发关闭', () => {
  const { view } = splitModeBlocks(WXML);
  assert.ok(view.indexOf('close-icon-btn') >= 0, '右上角关闭按钮必须保留');
  assert.ok(view.indexOf('catchtap="handleClose"') >= 0, '× 必须仍绑定 handleClose');

  const { instance } = loadComponent({});
  instance.data.mode = 'view';
  instance.handleClose({});
  assert.strictEqual(instance.events.length, 1);
  assert.strictEqual(instance.events[0].name, 'close');
  assert.strictEqual(instance.events[0].detail.mode, 'view');
  // 一次打开只关一次
  instance.handleClose({});
  assert.strictEqual(instance.events.length, 1);
});

test('3. 多图左右切换能力保留', () => {
  const { view } = splitModeBlocks(WXML);
  assert.ok(view.indexOf('<swiper') >= 0, '轮播保留');
  assert.ok(view.indexOf('bindchange="onSwiperChange"') >= 0, '滑动切换回调保留');
  assert.ok(view.indexOf('catchtap="goPrev"') >= 0, '上一张入口保留');
  assert.ok(view.indexOf('catchtap="goNext"') >= 0, '下一张入口保留');
  assert.ok(view.indexOf('records.length > 1') >= 0, '多图条件提示保留');

  const { instance } = loadComponent({});
  instance.data.mode = 'view';
  instance.data.viewList = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  instance.data.currentIndex = 0;

  instance.goNext();
  assert.strictEqual(instance.data.currentIndex, 1);
  assert.strictEqual(instance.data.viewCurrent.id, 'b');

  instance.goPrev();
  assert.strictEqual(instance.data.currentIndex, 0);

  // 首尾环形
  instance.goPrev();
  assert.strictEqual(instance.data.currentIndex, 2);
});

test('4. 只读模式仍禁止换图/编辑', () => {
  const { view } = splitModeBlocks(WXML);
  assert.strictEqual(view.indexOf('handleChoosePhoto'), -1, '查看模式不应绑定选图');
  assert.strictEqual(view.indexOf('camera-floating-btn'), -1, '查看模式不应有换图相机按钮');
  assert.strictEqual(view.indexOf('mood-selection-row'), -1, '查看模式不应有心情编辑区');

  let chooseCalled = 0;
  const { instance } = loadComponent({
    chooseMedia: () => {
      chooseCalled += 1;
    },
  });
  instance.data.mode = 'view';
  instance.handleChoosePhoto();
  assert.strictEqual(chooseCalled, 0, '查看模式调用选图必须被拦截');
  assert.strictEqual(instance.data.customPhoto, '', '查看模式选图被拦截后不应产生自定义照片');
});

test('5. 新建模式仅保留唯一「保存纪念卡」主按钮，次要按钮已移除', () => {
  const { create } = splitModeBlocks(WXML);

  assert.ok(create.indexOf('bottom-actions') >= 0, '新建模式底部操作区保留');
  assert.ok(create.indexOf('保存纪念卡') >= 0, '唯一主按钮文案为保存纪念卡');
  assert.ok(create.indexOf('bindtap="handleSaveFootprint"') >= 0, '主按钮绑定写记录并自动关闭');
  assert.strictEqual(create.indexOf('保存并关闭'), -1, '次要按钮已移除');
  assert.strictEqual(create.indexOf('close-text-btn'), -1, '次要按钮样式类已移除');
  assert.strictEqual(create.indexOf('bindtap="handleSavePoster"'), -1, '主按钮不再绑定保存到相册');
  assert.ok(create.indexOf('handleChoosePhoto') >= 0, '新建模式换图保留');
  assert.ok(create.indexOf('mood-selection-row') >= 0, '新建模式心情选择保留');
  assert.ok(create.indexOf('disabled="{{saving}}"') >= 0, '新建模式保存中禁用态保留');
});

test('6. 保存方法未被删除，新建模式关闭仍回传打卡数据', () => {
  assert.ok(JS_SRC.indexOf('handleSavePoster()') >= 0, 'handleSavePoster 必须保留');
  assert.ok(JS_SRC.indexOf('wx.saveImageToPhotosAlbum') >= 0, '保存到相册能力必须保留');
  assert.ok(JS_SRC.indexOf('handleCancelView()') >= 0, '兼容方法保留但不被查看模式引用');

  const { instance } = loadComponent({});
  instance.data.mode = 'create';
  instance.data.customPhoto = '/tmp/x.png';
  instance.data.albumSaved = true;
  instance.data.selectedMood = { emoji: '😊', text: '专注' };
  instance.handleClose({ fromOverlay: false });
  assert.strictEqual(instance.events.length, 1);
  assert.strictEqual(instance.events[0].detail.mode, 'create');
  assert.strictEqual(instance.events[0].detail.customPhoto, '/tmp/x.png');
  assert.strictEqual(instance.events[0].detail.albumSaved, true);
  assert.strictEqual(instance.events[0].detail.mood, '😊 专注');
});

test('7. 样式类保留（新建模式仍在用），次要按钮样式已移除', () => {
  assert.ok(WXSS.indexOf('.bottom-actions') >= 0, '.bottom-actions 供新建模式使用，必须保留');
  assert.ok(WXSS.indexOf('.primary-save-btn') >= 0, '.primary-save-btn 必须保留');
  assert.strictEqual(WXSS.indexOf('.close-text-btn'), -1, '.close-text-btn 次要按钮样式已移除');

  // 两处调用点：成长足迹传 mode="view"，首页不传（默认 create）
  assert.ok(/mode="view"/.test(CALENDAR_WXML), '成长足迹必须以只读模式打开');
  assert.strictEqual(INDEX_WXML.indexOf('mode="view"'), -1, '首页新建入口不应传 view 模式');
});

test('8. 查看模式顶部不再出现「只读」标签（内部状态术语不外露）', () => {
  const { view } = splitModeBlocks(WXML);

  assert.strictEqual(view.indexOf('只读'), -1, '用户可见区域不得出现「只读」');
  assert.strictEqual(view.indexOf('readonly-chip'), -1, '标签节点与样式类都要移除');
  assert.strictEqual(WXSS.indexOf('readonly-chip'), -1, '样式表里的 .readonly-chip 也应清理');

  // 标题区仍有「陪伴手账」与右上角 ×，删标签不影响结构
  assert.ok(view.indexOf('陪伴手账') >= 0, '标题保留');
  assert.ok(view.indexOf('banner-title-wrap') >= 0, '标题容器保留');
});

test('9. 多图提示精简为纯页码，单图时整块隐藏', () => {
  const { view } = splitModeBlocks(WXML);

  assert.ok(view.indexOf('{{currentIndex + 1}} / {{records.length}}') >= 0, '保留 1 / N 页码');
  assert.strictEqual(view.indexOf('左右滑动'), -1, '说明式文案应删除（左右箭头已足够）');
  assert.strictEqual(view.indexOf('查看全部照片'), -1);
  assert.ok(
    view.indexOf('wx:if="{{records.length > 1}}"') >= 0,
    '只有一张照片时不显示页码'
  );

  // 页码仍然居中：容器是纵向 flex 居中，文字再补一次 text-align
  assert.ok(WXSS.indexOf('.swipe-hint') >= 0);
  const hint = WXSS.match(/\.swipe-hint\s*{[^}]*}/);
  assert.ok(hint, '找不到 .swipe-hint');
  assert.ok(hint[0].includes('text-align: center'), '页码需要居中');
});
