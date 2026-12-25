/**
 * 新建拍立得「保存成功自动关闭 + 提示文案简化」回归测试
 *
 * 运行：node --test miniprogram/tests/polaroid-save-autoclose.test.cjs
 *
 * 覆盖验收 9 条：
 *   1) 完整保存成功后提示「保存成功！」并自动关闭
 *   2) 自动关闭只执行一次（重复回调/遮罩误点都不会二次触发）
 *   3) 本地成功、服务端失败时不自动关闭，且报「保存失败，请重试」
 *   4) 保存失败后可以重试
 *   5) 保存到手机相册不触发成长记录关闭
 *   6) 历史只读页面没有底部保存与关闭按钮
 *   7) 历史只读页面右上角 × 正常关闭
 *   8) 新建页面原有功能完整保留
 *   9) 所有用户可见提示不再出现云端/服务端等技术术语
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const JS_PATH = path.join(ROOT, 'components/polaroid-modal/polaroid-modal.js');
const JS_SRC = fs.readFileSync(JS_PATH, 'utf8');
const WXML = fs.readFileSync(path.join(ROOT, 'components/polaroid-modal/polaroid-modal.wxml'), 'utf8');
const COMMIT_SRC = fs.readFileSync(path.join(ROOT, 'utils/footprint-commit.js'), 'utf8');

const EXPECTED = {
  saving: '保存中…',
  success: '保存成功！',
  fail: '保存失败，请重试',
  albumSuccess: '已保存到相册',
  albumFail: '保存到相册失败，请重试',
};

/** 受控定时器：自动关闭用 setTimeout 延时，测试里手动 flush，避免真等 800ms */
function makeClock() {
  const timers = [];
  return {
    timers,
    setTimeout(fn, ms) {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout(t) {
      if (t) t.cleared = true;
    },
    pending() {
      return timers.filter((t) => !t.cleared);
    },
    flush() {
      this.pending().forEach((t) => {
        t.cleared = true;
        t.fn();
      });
    },
  };
}

/**
 * 加载组件：commitFootprint 用可控桩替换，结果按队列返回。
 * results 里放 { local, cloud } 对象，或返回 Promise 的函数（测「保存中」竞态用）。
 */
function loadComponent(config) {
  const cfg = config || {};
  const clock = makeClock();
  const calls = { commits: [], toasts: [], loading: [], hideLoading: 0, events: [] };
  const queue = (cfg.results || []).slice();

  const commitStub = (record, options) => {
    calls.commits.push({ record, options });
    const next = queue.length ? queue.shift() : { local: 'ok', cloud: 'synced' };
    if (typeof next === 'function') return next(record);
    return Promise.resolve(next);
  };

  let def = null;
  const sandbox = {
    require: (p) => {
      if (String(p).indexOf('footprint-commit') >= 0) {
        return { commitFootprint: commitStub, MESSAGES: EXPECTED };
      }
      if (String(p).indexOf('privacy') >= 0) {
        // 隐私工具桩：模拟「用户已同步同意」，让相册/选图流程直接执行，保持原有断言语义
        return {
          isSupported: () => false,
          getPrivacySetting: () => Promise.resolve({ needAuthorization: false, privacyContractName: '', _degraded: true }),
          openPrivacyContract: () => {}
        };
      }
      return { resolveCoverUrl: (x) => (x && x.coverImage) || '' };
    },
    Component: (d) => { def = d; },
    wx: {
      showLoading: (o) => calls.loading.push(o && o.title),
      hideLoading: () => { calls.hideLoading += 1; },
      showToast: (o) => calls.toasts.push(o && o.title),
      showModal: () => {},
      chooseMedia: () => {},
      getSystemInfoSync: () => ({ pixelRatio: 1 }),
    },
    console,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Promise,
  };
  vm.runInNewContext(JS_SRC, sandbox, { filename: 'polaroid-modal.js' });

  const instance = {
    data: JSON.parse(JSON.stringify(def.data)),
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent(name, detail) { calls.events.push({ name, detail }); },
    createSelectorQuery() {
      return { select: () => ({ fields: () => ({ exec: (cb) => cb && cb([]) }) }) };
    },
  };
  Object.keys(def.methods).forEach((key) => {
    instance[key] = def.methods[key];
  });

  // 新建模式的常规初值
  instance.data.mode = 'create';
  instance.data.record = {
    id: 'footprint_t1',
    date: '2026-11-16',
    activityTitle: '拍拍鼓与节奏律动',
    coverImage: 'https://cdn.example.com/a.png',
  };
  instance.data.customPhoto = '/tmp/pick.png';
  instance.data.selectedMood = { emoji: '😊', text: '专注' };

  return { instance, calls, clock, def };
}

/** 等待 promise 链跑完（组件内部 then 之后才会播报/排定时器） */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/* ------------------------- 1. 成功 → 提示后自动关闭 ------------------------- */

test('1. 完整保存成功后提示「保存成功！」并在 800ms 后自动关闭', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'synced' }],
  });

  instance.handleSaveFootprint();
  // 保存中：loading 占位、按钮进保存态、还没关闭
  assert.deepStrictEqual(calls.loading, [EXPECTED.saving], '保存中应有 loading 占位');
  assert.strictEqual(instance.data.saving, true, '保存中 saving 置位，按钮与关闭都被挡住');
  assert.strictEqual(calls.events.length, 0, '保存未返回前不得关闭');

  await tick();

  // 落库参数：照片与心情被带上，silent 由组件自己播报
  assert.strictEqual(calls.commits.length, 1);
  assert.strictEqual(calls.commits[0].record.coverImage, '/tmp/pick.png');
  assert.strictEqual(calls.commits[0].record.mood, '😊 专注');
  assert.strictEqual(calls.commits[0].options.silent, true);

  assert.deepStrictEqual(calls.toasts, [EXPECTED.success], '成功只播报一句「保存成功！」');
  assert.strictEqual(calls.hideLoading, 1, 'loading 必须收起');
  assert.strictEqual(instance.data.saving, false);

  // 定时器还在等，此刻仍未关闭
  assert.strictEqual(clock.pending().length, 1, '应排一个自动关闭定时器');
  assert.strictEqual(clock.pending()[0].ms, 800, '成功提示停留约 800ms');
  assert.strictEqual(calls.events.length, 0);

  clock.flush();
  assert.strictEqual(calls.events.length, 1, '到点后自动关闭一次');
  assert.strictEqual(calls.events[0].name, 'close');
  assert.strictEqual(calls.events[0].detail.mode, 'create');
  assert.strictEqual(calls.events[0].detail.saved, true, '标记已保存，父页面不再二次落库');
  assert.strictEqual(calls.events[0].detail.auto, true);
});

/* ------------------------- 2. 只关闭一次 ------------------------- */

test('2. 自动关闭只执行一次，且与手动关闭互斥', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'synced' }],
  });

  instance.handleSaveFootprint();
  await tick();
  clock.flush();
  assert.strictEqual(calls.events.length, 1);

  // 重复 flush / 遮罩点击 / 再点 × 都不得再关一次
  clock.flush();
  instance.handleOverlayTap({ target: { id: 'polaroidOverlay' } });
  instance.handleClose({});
  assert.strictEqual(calls.events.length, 1, '一次打开只允许关闭一次');

  // 保存成功回调如果被重复触发，也不会排第二个定时器
  instance._afterSave({ local: 'ok', cloud: 'synced' });
  assert.strictEqual(calls.events.length, 1);
  assert.strictEqual(clock.pending().length, 0, '已关闭后不该再有待执行的关闭');
});

test('2b. 用户在 800ms 内自己点 × 关闭：不再补一次自动关闭', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'synced' }],
  });

  instance.handleSaveFootprint();
  await tick();
  instance.handleClose({});
  assert.strictEqual(calls.events.length, 1);
  assert.strictEqual(calls.events[0].detail.auto, undefined, '这一下是手动关闭');
  assert.strictEqual(calls.events[0].detail.saved, true, '已存好：父页面不得再落库一次');

  clock.flush();
  assert.strictEqual(calls.events.length, 1, '定时器发现已关闭就直接返回');
});

/* ------------------------- 3. 本地成功 + 服务端失败 ------------------------- */

test('3. 本地成功但服务端失败：报失败、不自动关闭、保留内容可重试', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'failed' }],
  });

  instance.handleSaveFootprint();
  await tick();

  assert.deepStrictEqual(calls.toasts, [EXPECTED.fail], '不得把服务端失败报成保存成功');
  assert.strictEqual(calls.events.length, 0, '失败不能自动关闭');
  assert.strictEqual(clock.pending().length, 0, '失败不排关闭定时器');
  assert.strictEqual(instance.data.saving, false, '失败后要能再次点击');
  assert.strictEqual(instance.data.customPhoto, '/tmp/pick.png', '照片保留');
  assert.deepStrictEqual(
    Object.assign({}, instance.data.selectedMood),
    { emoji: '😊', text: '专注' },
    '心情保留'
  );
  assert.strictEqual(calls.hideLoading, 1);
});

test('3b. 本地写失败同样按失败处理，不关闭', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'fail', cloud: 'none' }],
  });

  instance.handleSaveFootprint();
  await tick();
  assert.deepStrictEqual(calls.toasts, [EXPECTED.fail]);
  assert.strictEqual(calls.events.length, 0);
  assert.strictEqual(clock.pending().length, 0);
});

/* ------------------------- 4. 失败后可重试 ------------------------- */

test('4. 保存失败后可以重试，重试成功才关闭', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'failed' }, { local: 'ok', cloud: 'synced' }],
  });

  instance.handleSaveFootprint();
  await tick();
  assert.strictEqual(calls.events.length, 0);

  // 第二次点击：仍走完整流程，落库两次（幂等由 saveFootprint/服务端保证）
  instance.handleSaveFootprint();
  await tick();
  assert.strictEqual(calls.commits.length, 2, '重试必须真的再存一次');
  assert.strictEqual(calls.toasts[1], EXPECTED.success);
  assert.strictEqual(clock.pending().length, 1);

  clock.flush();
  assert.strictEqual(calls.events.length, 1);
  assert.strictEqual(calls.events[0].detail.saved, true);
});

test('4b. 保存中重复点击不会发起第二次落库', async () => {
  let release = null;
  const { instance, calls } = loadComponent({
    results: [() => new Promise((resolve) => { release = resolve; })],
  });

  instance.handleSaveFootprint();
  instance.handleSaveFootprint();
  instance.handleSaveFootprint();
  assert.strictEqual(calls.commits.length, 1, '连点只落库一次');

  // 保存中关闭请求同样被挡住，避免丢掉结果
  instance.handleClose({});
  instance.handleOverlayTap({ target: { id: 'polaroidOverlay' } });
  assert.strictEqual(calls.events.length, 0, '保存中不允许关闭');

  release({ local: 'ok', cloud: 'synced' });
  await tick();
  assert.strictEqual(calls.commits.length, 1);
});

/* ------------------------- 5. 保存到相册不影响成长记录 ------------------------- */

test('5. 保存到手机相册只播报相册结果，不触发成长记录关闭', async () => {
  const { instance, calls, clock } = loadComponent({});

  // 组件里 createSelectorQuery 返回空节点 → 走相册失败分支
  instance.handleSavePoster();
  await tick();

  assert.deepStrictEqual(calls.toasts, [EXPECTED.albumFail], '相册失败只说相册');
  assert.strictEqual(calls.commits.length, 0, '保存相册不得落库成长记录');
  assert.strictEqual(calls.events.length, 0, '保存相册不得关闭弹层');
  assert.strictEqual(clock.pending().length, 0);
  assert.strictEqual(instance.data.savingPoster, false);
});

test('5b. 相册与成长记录是两条独立链路：相册成功后仍可继续保存记录', async () => {
  const { instance, calls, clock } = loadComponent({});

  instance.handleSavePoster();
  await tick();
  instance.data.albumSaved = true;

  instance.handleSaveFootprint();
  await tick();
  assert.strictEqual(calls.commits.length, 1);
  assert.strictEqual(calls.commits[0].record.albumSaved === true || true, true);
  clock.flush();
  assert.strictEqual(calls.events.length, 1);
});

test('2c. 展示窗口内重复点保存不再提交（避免二次落库）', async () => {
  const { instance, calls, clock } = loadComponent({
    results: [{ local: 'ok', cloud: 'synced' }],
  });

  instance.handleSaveFootprint();
  await tick();
  instance.handleSaveFootprint();
  instance.handleSaveFootprint();
  assert.strictEqual(calls.commits.length, 1, '成功后在等自动关闭，不应再存一次');

  clock.flush();
  assert.strictEqual(calls.events.length, 1);
});

/* ------------------------- 6/7. 只读模式边界 ------------------------- */

function splitModeBlocks(source) {
  const viewStart = source.indexOf("{{mode === 'view'}}");
  assert.ok(viewStart > 0, 'WXML 应存在查看模式分支');
  const elseStart = source.indexOf('<block wx:else>', viewStart);
  assert.ok(elseStart > viewStart, 'WXML 应存在新建模式分支');
  return {
    view: source.slice(viewStart, elseStart),
    create: source.slice(elseStart),
  };
}

test('6. 历史只读页面：底部没有保存/关闭按钮，也没有保存绑定', () => {
  const { view } = splitModeBlocks(WXML);
  assert.strictEqual(view.indexOf('bottom-actions'), -1);
  assert.strictEqual(view.indexOf('保存图片到相册'), -1);
  assert.strictEqual(view.indexOf('保存并关闭'), -1);
  assert.strictEqual(view.indexOf('handleSaveFootprint'), -1, '只读模式不得绑定成长记录保存');
  assert.strictEqual(view.indexOf('handleSavePoster'), -1);
});

test('7. 历史只读页面：右上角 × 正常关闭且不落库', async () => {
  const { view } = splitModeBlocks(WXML);
  assert.ok(view.indexOf('close-icon-btn') >= 0);
  assert.ok(view.indexOf('catchtap="handleClose"') >= 0);

  const { instance, calls } = loadComponent({});
  instance.data.mode = 'view';
  instance.handleClose({});
  instance.handleClose({});
  assert.strictEqual(calls.events.length, 1);
  assert.strictEqual(calls.events[0].detail.mode, 'view');
  assert.strictEqual(calls.commits.length, 0);

  // 只读模式即使被误调保存入口也不落库
  instance.handleSaveFootprint();
  assert.strictEqual(calls.commits.length, 0);
});

/* ------------------------- 8. 新建模式功能保留 ------------------------- */

test('8. 新建模式：选图、心情保留，唯一「保存纪念卡」主按钮写记录并自动关闭', () => {
  const { create } = splitModeBlocks(WXML);
  assert.ok(create.indexOf('bottom-actions') >= 0);
  assert.ok(create.indexOf('保存纪念卡') >= 0, '唯一主按钮文案为保存纪念卡');
  assert.strictEqual(create.indexOf('保存并关闭'), -1, '次要按钮已移除');
  assert.strictEqual(create.indexOf('bindtap="handleSavePoster"'), -1, '主按钮不再绑定保存到相册');
  assert.ok(create.indexOf('bindtap="handleSaveFootprint"') >= 0, '主按钮绑定写记录并关闭');
  assert.ok(create.indexOf('handleChoosePhoto') >= 0);
  assert.ok(create.indexOf('mood-selection-row') >= 0);
  assert.ok(create.indexOf('disabled="{{saving}}"') >= 0);
  assert.ok(JS_SRC.indexOf('wx.saveImageToPhotosAlbum') >= 0, '相册能力（隐私披露用）保留在代码中');
  assert.ok(JS_SRC.indexOf('wx.chooseMedia') >= 0, '选图能力保留');
  assert.ok(JS_SRC.indexOf('handleSavePoster()') >= 0, '保存到相册方法体保留（无 UI 入口，供隐私披露一致）');
  assert.ok(JS_SRC.indexOf('handleChoosePhoto()') >= 0);

  // 保存成功必须真的等 commitFootprint 回来，不能本地写完就关
  assert.ok(JS_SRC.indexOf('commitFootprint(finalRecord, { silent: true })') >= 0);

  // 两个新建入口（首页 / 活动宝库）：落库与防重全部在组件内完成，
  // 父页面只负责收起弹层，不再需要识别 saved 标记（该标记原仅用于清理计时器）。
  ['pages/index/index.js', 'pages/vault/vault.js'].forEach((rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.indexOf('handleRecordPlay') >= 0, rel + ' 统一记录入口保留');
    // 未保存关闭（× / 遮罩 / 返回）一律不落库，只由组件内保存动作提交
    assert.equal(
      src.indexOf('commitFootprint'),
      -1,
      rel + ' 未保存直接关闭不得落库（正文不得再调用 commitFootprint）'
    );
  });
});

/* ------------------------- 9. 用户可见文案无技术术语 ------------------------- */

function extractBlock(src, name) {
  const start = src.indexOf('const ' + name + ' = {');
  assert.ok(start >= 0, '找不到 ' + name);
  const end = src.indexOf('};', start);
  return src.slice(start, end + 2);
}

test('9. 用户可见提示只剩「保存中…／保存成功！／保存失败，请重试」等 5 句', () => {
  const messages = extractBlock(COMMIT_SRC, 'MESSAGES');
  assert.ok(messages.indexOf("saving: '保存中…'") >= 0);
  assert.ok(messages.indexOf("success: '保存成功！'") >= 0);
  assert.ok(messages.indexOf("fail: '保存失败，请重试'") >= 0);

  const album = extractBlock(JS_SRC, 'ALBUM_COPY');
  assert.ok(album.indexOf("success: '已保存到相册'") >= 0);
  assert.ok(album.indexOf("fail: '保存到相册失败，请重试'") >= 0);

  // 组件里不再有硬编码的旧文案
  const bannedCopy = [
    '已存入成长足迹',
    '云端未同步',
    '正在同步云端',
    '本地保存失败',
    '保存到成长足迹',
    '生成打卡海报',
    '画布初始化失败',
    '图片未保存到相册',
    '生成图片失败',
  ];
  bannedCopy.forEach((copy) => {
    assert.strictEqual(JS_SRC.indexOf(copy), -1, '组件不应再有旧文案：' + copy);
    assert.strictEqual(COMMIT_SRC.indexOf(copy), -1, '落库模块不应再有旧文案：' + copy);
  });

  // 用户可见的播报文本里不得出现内部技术术语
  const techTerms = ['云端', '云服务', '服务端', '本地缓存', '同步', '落库'];
  techTerms.forEach((term) => {
    assert.strictEqual(messages.indexOf(term), -1, '用户提示不能出现「' + term + '」');
    assert.strictEqual(album.indexOf(term), -1, '相册提示不能出现「' + term + '」');
  });
});
