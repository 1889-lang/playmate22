/**
 * 演示足迹注入移除后的回归测试（不依赖微信运行时）
 *
 * 运行：node --test miniprogram/tests/footprint-seed-removal.test.cjs
 *
 * 覆盖：
 *   1) 空存储：getAllFootprints 返回空数组，且不生成本地写入
 *   2) 空存储派生查询：getMarkedDates / getFootprintsByDate 均为空
 *   3) 已有真实足迹：原记录完整保留（字段、顺序不变）
 *   4) 保存新足迹：正常写入 + 同 id 幂等
 *   5) 云端合并：服务器字段优先、保留本地独有、按时间倒序
 *   6) 同步标记：markFootprintsSynced 正常打标
 *   7) 源码层面：seed-1 / seed-2 / DEFAULT_SEEDS 已彻底移除
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

/** 最小的 wx 桩：内存 Map + 写入计数器 */
function createWx(initial) {
  const store = new Map(Object.entries(initial || {}));
  const wx = {
    writes: 0,
    reads: 0,
    getStorageSync(k) {
      wx.reads += 1;
      return store.has(k) ? store.get(k) : '';
    },
    setStorageSync(k, v) {
      wx.writes += 1;
      store.set(k, v);
    },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'release' } }),
    __store: store,
  };
  return wx;
}

/** 每次调用都重新加载 storage.js，保证模块级状态互不干扰 */
function loadStorage(wx) {
  const file = path.join(ROOT, 'utils/storage.js');
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    require(p) {
      // 账号分区依赖只提供最小桩：本文件只验证足迹本身的读写与幂等语义
      if (p === './account-scope') {
        return {
          GUEST_SCOPE: 'guest',
          getScope: () => 'guest',
          isGuestScope: (s) => !s || s === 'guest',
          toScope: (id) => (id ? 'u:' + id : 'guest'),
          readScoped: () => null,
          writeScoped: () => true,
          removeScoped: () => false,
        };
      }
      throw new Error('storage.js 不应 require 外部模块: ' + p);
    },
    console,
    wx,
    Date,
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
  return module.exports;
}

const KEY = 'companion_footprints';

/* ----------------- 1. 新用户首次打开：成长足迹为空 ----------------- */

test('空存储：getAllFootprints 返回空数组，不再注入演示足迹', () => {
  const wx = createWx();
  const storage = loadStorage(wx);
  const list = storage.getAllFootprints();

  assert.ok(Array.isArray(list), '应返回数组');
  assert.strictEqual(list.length, 0, '新用户不应有任何足迹');
  list.forEach((item) => {
    assert.notStrictEqual(item.id, 'seed-1', '不得出现 seed-1');
    assert.notStrictEqual(item.id, 'seed-2', '不得出现 seed-2');
  });
});

test('空存储：读取不产生任何本地写入（不清空也不写入）', () => {
  const wx = createWx();
  const storage = loadStorage(wx);
  storage.getAllFootprints();
  storage.getAllFootprints();
  storage.getMarkedDates();

  assert.strictEqual(wx.writes, 0, '只读操作不得写存储，实际写入 ' + wx.writes + ' 次');
  assert.strictEqual(wx.__store.has(KEY), false, '不得凭空创建存储键');
});

test('空存储派生查询：日历标记与按日查询均为空', () => {
  const wx = createWx();
  const storage = loadStorage(wx);

  assert.strictEqual(storage.getMarkedDates().length, 0, '日历不应有标记日期');
  assert.strictEqual(storage.getFootprintsByDate('2026-11-04').length, 0, '不得命中演示日期');
});

/* ----------------- 2. 已有真实足迹：完整保留 ----------------- */

test('已有真实足迹：原记录完整保留，字段与顺序不变', () => {
  const real = [
    { id: 'fp-a', date: '2026-11-15', activityTitle: '彩色纸条沙沙响', totalCount: 3, timestamp: 300 },
    { id: 'fp-b', date: '2026-11-14', activityTitle: '翻身小飞机', totalCount: 1, timestamp: 200 },
  ];
  const snapshot = JSON.parse(JSON.stringify(real));

  const wx = createWx({ [KEY]: real });
  const storage = loadStorage(wx);
  const list = storage.getAllFootprints();

  assert.strictEqual(list.length, 2, '真实记录条数不变');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(list)), snapshot, '内容与顺序必须完全一致');
  assert.strictEqual(wx.writes, 0, '读取已有数据不应触发写入');
});

test('已有真实足迹：日历标记来自真实记录', () => {
  const wx = createWx({
    [KEY]: [
      { id: 'fp-a', date: '2026-11-15', timestamp: 2 },
      { id: 'fp-b', date: '2026-11-15', timestamp: 1 },
      { id: 'fp-c', date: '2026-11-13', timestamp: 0 },
    ],
  });
  const storage = loadStorage(wx);

  // 跨 vm realm 的数组原型不同，比较前转成宿主 realm 的纯数据
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(storage.getMarkedDates())),
    ['2026-11-15', '2026-11-13'],
    '同一天应去重'
  );
});

/* ----------------- 3. 正常完成活动并保存 ----------------- */

test('保存新足迹：空存储首次保存成功写入', () => {
  const wx = createWx();
  const storage = loadStorage(wx);
  const record = { id: 'fp-new', date: '2026-11-16', activityTitle: '彩色手绢抽抽乐', totalCount: 1, timestamp: 400 };

  const ok = storage.saveFootprint(record);
  assert.strictEqual(ok, true, '首次保存应返回 true');
  assert.strictEqual(wx.__store.get(KEY).length, 1, '应写入 1 条');
  assert.strictEqual(wx.__store.get(KEY)[0].id, 'fp-new');
});

test('保存新足迹：同 id 幂等，不产生重复且不重复写盘', () => {
  const wx = createWx();
  const storage = loadStorage(wx);
  const record = { id: 'fp-dup', date: '2026-11-16', activityTitle: '测试活动', timestamp: 500 };

  assert.strictEqual(storage.saveFootprint(record), true);
  const writesAfterFirst = wx.writes;
  assert.strictEqual(storage.saveFootprint(record), true, '重复保存仍返回 true');
  assert.strictEqual(wx.__store.get(KEY).length, 1, '不得产生重复记录');
  assert.strictEqual(wx.writes, writesAfterFirst, '幂等命中不应再次写盘');
});

test('保存新足迹：无 id 的记录不写入', () => {
  const wx = createWx();
  const storage = loadStorage(wx);
  assert.strictEqual(storage.saveFootprint({ date: '2026-11-16' }), false);
  assert.strictEqual(wx.writes, 0);
});

/* ----------------- 4. 云端迁移逻辑不受影响 ----------------- */

test('云端合并：服务器字段优先、保留本地独有、按时间倒序', () => {
  const wx = createWx({
    [KEY]: [
      { id: 'fp-local-only', date: '2026-11-10', activityTitle: '本地独有', timestamp: 100 },
      { id: 'fp-shared', date: '2026-11-11', activityTitle: '旧标题', timestamp: 150 },
    ],
  });
  const storage = loadStorage(wx);

  const merged = storage.mergeServerFootprints([
    { id: 'fp-shared', date: '2026-11-11', activityTitle: '服务器标题', timestamp: 300 },
    { id: 'fp-cloud-only', date: '2026-11-12', activityTitle: '仅云端', timestamp: 200 },
  ]);

  assert.strictEqual(merged.length, 3, '本地独有 + 共有 + 仅云端 = 3 条');
  assert.strictEqual(merged[0].id, 'fp-shared', '应按 timestamp 倒序，服务器记录排最前');
  assert.strictEqual(merged[0].activityTitle, '服务器标题', '同 id 以服务器字段为准');
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(merged.map((x) => x.id))),
    ['fp-shared', 'fp-cloud-only', 'fp-local-only'],
    '排序或成员不正确'
  );
});

test('云端合并：服务器返回空数组时不改动本地', () => {
  const wx = createWx({ [KEY]: [{ id: 'fp-keep', date: '2026-11-10', timestamp: 1 }] });
  const storage = loadStorage(wx);

  const merged = storage.mergeServerFootprints([]);
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].id, 'fp-keep');
  assert.strictEqual(wx.writes, 0, '空服务器数据不应触发写盘');
});

test('同步标记：markFootprintsSynced 正常打标且不改动其他记录', () => {
  const wx = createWx({
    [KEY]: [
      { id: 'fp-a', date: '2026-11-15', timestamp: 2 },
      { id: 'fp-b', date: '2026-11-14', timestamp: 1 },
    ],
  });
  const storage = loadStorage(wx);

  storage.markFootprintsSynced(['fp-a'], 'user-9');
  const list = wx.__store.get(KEY);

  assert.strictEqual(list[0].syncOwner, 'user-9', '命中记录应打标');
  assert.ok(list[0].syncedAt > 0, '应写入 syncedAt');
  assert.strictEqual(list[1].syncOwner, undefined, '未命中记录不得被改动');
});

/* ----------------- 5. 源码层面：演示数据已彻底移除 ----------------- */

test('源码已不再包含 seed-1 / seed-2 / DEFAULT_SEEDS', () => {
  const code = fs.readFileSync(path.join(ROOT, 'utils/storage.js'), 'utf8');
  assert.strictEqual(code.includes('DEFAULT_SEEDS'), false, '不得残留 DEFAULT_SEEDS');
  assert.strictEqual(code.includes('seed-1'), false, '不得残留 seed-1');
  assert.strictEqual(code.includes('seed-2'), false, '不得残留 seed-2');
  assert.strictEqual(code.includes('寻找躲猫猫'), false, '不得残留演示标题');
  assert.strictEqual(code.includes('俯卧爬行逗引'), false, '不得残留演示标题');
});
