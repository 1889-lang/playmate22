/**
 * P2 隔离测试：游客期本地足迹登录后批量迁移
 *
 * 运行：node miniprogram/tests/footprint-sync.test.cjs
 *
 * 做法：不启动微信开发者工具，用最小 wx 桩 + 内存版「服务器」跑 utils/records-api.js 的
 * 真实代码路径（含 user-request 的登录态判断、request.js 的重试与错误分类）。
 * 小程序 utils 是 CommonJS，但仓库根 package.json 是 ESM，因此这里用一个极小的
 * 模块加载器按 CommonJS 语义执行这些文件，不修改项目配置。
 *
 * 覆盖：首次迁移、部分已在云端、部分失败后续补齐、重复登录、空本地、云端拉取失败、
 *       跨账号隔离、登录后新足迹仍实时上传。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/* ---------------- 极小 CommonJS 加载器（仅用于测试小程序 utils） ---------------- */

const moduleCache = new Map();

function resolveFile(baseDir, request) {
  const target = path.resolve(baseDir, request);
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target;
  if (fs.existsSync(target + '.js')) return target + '.js';
  if (fs.existsSync(path.join(target, 'index.js'))) return path.join(target, 'index.js');
  throw new Error('无法解析模块: ' + request + ' (from ' + baseDir + ')');
}

function loadModule(request, baseDir) {
  const filename = resolveFile(baseDir, request);
  if (moduleCache.has(filename)) return moduleCache.get(filename).exports;

  const mod = { exports: {} };
  moduleCache.set(filename, mod);
  const code = fs.readFileSync(filename, 'utf8');
  const fn = new Function('module', 'exports', 'require', 'wx', code);
  const localRequire = (next) => {
    if (next.startsWith('.')) return loadModule(next, path.dirname(filename));
    return require(next);
  };
  fn(mod, mod.exports, localRequire, global.wx);
  return mod.exports;
}

/* ---------------- wx 桩 ---------------- */

const storage = new Map();
const server = {
  records: [],
  failNext: 0, // >0 时下一次请求强制失败（模拟网络/5xx）
  failMode: 'network',
  posts: 0,
  gets: 0,
};

global.wx = {
  getAccountInfoSync() {
    return { miniProgram: { envVersion: 'develop' } };
  },
  getStorageSync(key) {
    return storage.has(key) ? storage.get(key) : '';
  },
  setStorageSync(key, value) {
    storage.set(key, value);
  },
  removeStorageSync(key) {
    storage.delete(key);
  },
  request(options) {
    const isPost = (options.method || 'GET') === 'POST';
    if (isPost) server.posts += 1;
    else server.gets += 1;

    if (server.failNext > 0) {
      server.failNext -= 1;
      if (server.failMode === '500') {
        options.success({ statusCode: 500, data: { message: 'boom' } });
        return;
      }
      options.fail({ errMsg: 'request:fail network' });
      return;
    }

    if (isPost) {
      const body = options.data || {};
      if (body.legacyId) {
        const existed = server.records.find((r) => r.legacyId === body.legacyId);
        if (existed) {
          options.success({ statusCode: 200, data: { record: existed, duplicated: true, verified: false } });
          return;
        }
      }
      const row = {
        id: 'srv_' + (server.records.length + 1),
        legacyId: body.legacyId || null,
        activityId: body.activityId || null,
        activityTitle: body.activityTitle,
        durationMinutes: body.durationMinutes || null,
        playedAt: body.playedAt || new Date().toISOString(),
        sessionId: body.sessionId || null,
      };
      server.records.push(row);
      options.success({
        statusCode: 200,
        data: { record: row, duplicated: false, verified: Boolean(body.sessionId) },
      });
      return;
    }

    const url = String(options.url || '');
    const page = Number((url.match(/page=(\d+)/) || [])[1] || 1);
    const pageSize = Number((url.match(/pageSize=(\d+)/) || [])[1] || 50);
    const start = (page - 1) * pageSize;
    options.success({
      statusCode: 200,
      data: {
        items: server.records.slice(start, start + pageSize),
        total: server.records.length,
        page,
        pageSize,
      },
    });
  },
};

/* ---------------- 被测模块 ---------------- */

const utilsDir = path.join(__dirname, '..', 'utils');
const storageUtil = loadModule(path.join(utilsDir, 'storage.js'), __dirname);
const recordsApi = loadModule(path.join(utilsDir, 'records-api.js'), __dirname);
const auth = loadModule(path.join(utilsDir, 'auth.js'), __dirname);
const accountScope = loadModule(path.join(utilsDir, 'account-scope.js'), __dirname);

const FOOTPRINTS_KEY = 'companion_footprints';
let seed = 0;
let passed = 0;
const failures = [];

function reset(ownerKey) {
  server.records = [];
  server.failNext = 0;
  server.failMode = 'network';
  server.posts = 0;
  server.gets = 0;
  storage.clear();
  storage.set('pm_token', 'test-token-no-exp');
  storage.set('pm_user', { id: ownerKey || 'user-a' });
}

function localRecords(count, ownerKey) {
  const list = [];
  for (let i = 0; i < count; i += 1) {
    seed += 1;
    const item = {
      id: 'footprint_' + seed,
      date: '2026-11-0' + ((i % 5) + 1),
      activityTitle: '本地活动' + seed,
      durationMinutes: 5,
      totalCount: 1,
      timestamp: Date.now() - i * 1000,
    };
    // 归属在落库时就确定：只有明确属于当前账号的记录才允许上传
    if (ownerKey) item.ownerKey = accountScope.toScope(ownerKey);
    list.push(item);
  }
  return list;
}

function setLocal(list) {
  storage.set(FOOTPRINTS_KEY, list);
}

function getLocal() {
  return storage.get(FOOTPRINTS_KEY) || [];
}

async function it(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (error) {
    failures.push({ name, error });
    console.log('FAIL ' + name + ' → ' + (error && error.message));
  }
}

(async () => {
  await it('P2-1 本账号归属的 5 条足迹，登录后全部上传到云端', async () => {
    reset('user-a');
    const local = localRecords(5, 'user-a');
    setLocal(local);

    const res = await recordsApi.uploadLocalFootprints({
      records: local,
      ownerKey: 'user-a',
      onUploaded: (rec) => storageUtil.markFootprintsSynced([rec.id], accountScope.toScope('user-a')),
    });

    assert.equal(res.ok, true);
    assert.equal(res.uploaded, 5);
    assert.equal(res.failed, 0);
    assert.equal(server.records.length, 5);
    const marked = getLocal().filter((r) => r.syncOwner === 'u:user-a');
    assert.equal(marked.length, 5, '本地记录标记为本账号已同步');
    assert.equal(getLocal().length, 5, '本地记录一条都不少');
  });

  await it('P2-2 云端已有 2 条时只补传剩余 3 条，总量仍是 5', async () => {
    reset('user-a');
    const local = localRecords(5, 'user-a');
    setLocal(local);
    server.records = local.slice(0, 2).map((rec, i) => ({
      id: 'srv_pre_' + i,
      legacyId: rec.id,
      activityTitle: rec.activityTitle,
      playedAt: new Date().toISOString(),
    }));

    const res = await recordsApi.uploadLocalFootprints({ records: local, ownerKey: 'user-a' });
    assert.equal(res.uploaded, 3);
    assert.equal(res.skipped, 2);
    assert.equal(server.records.length, 5, '重复登录不会产生重复足迹');
  });

  await it('P2-3 上传中途网络失败：停止并保留本地，恢复后能补齐', async () => {
    reset('user-a');
    const local = localRecords(5, 'user-a');
    setLocal(local);

    const originRequest = global.wx.request;
    let uploadCount = 0;
    global.wx.request = function (options) {
      const isPost = (options.method || 'GET') === 'POST';
      if (isPost) {
        uploadCount += 1;
        if (uploadCount === 2) {
          options.fail({ errMsg: 'request:fail timeout' });
          return;
        }
      }
      originRequest.call(global.wx, options);
    };

    const first = await recordsApi.uploadLocalFootprints({ records: local, ownerKey: 'user-a' });
    global.wx.request = originRequest;

    assert.equal(first.ok, false, '有失败不能报成功');
    assert.equal(first.stopped, true, '遇到网络类错误立即停止');
    assert.equal(server.records.length, 1, '只有第一条成功');
    assert.equal(getLocal().length, 5, '本地足迹一条都不能丢');

    const retry = await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-a' });
    assert.equal(retry.ok, true);
    assert.equal(retry.uploaded, 4);
    assert.equal(server.records.length, 5);
  });

  await it('P2-4 重复登录/重复打开页面不会重复创建', async () => {
    reset('user-a');
    const local = localRecords(3, 'user-a');
    setLocal(local);

    await recordsApi.uploadLocalFootprints({ records: local, ownerKey: 'user-a' });
    await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-a' });
    const third = await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-a' });

    assert.equal(server.records.length, 3);
    assert.equal(third.uploaded, 0);
    assert.equal(third.skipped, 3);
  });

  await it('P2-5 本地为空时不做任何上传', async () => {
    reset('user-a');
    server.posts = 0;
    server.gets = 0;
    const res = await recordsApi.uploadLocalFootprints({ records: [], ownerKey: 'user-a' });
    assert.equal(res.total, 0);
    assert.equal(server.posts, 0);
    assert.equal(server.gets, 0, '连拉取都不发');
  });

  await it('P2-6 云端拉取失败时本地足迹不丢', async () => {
    reset('user-a');
    const local = localRecords(4);
    setLocal(local);
    // request.js 对网络错误会重试 1 次，所以要让连续两次都失败才算拉取失败
    server.failNext = 2;
    server.failMode = 'network';

    const res = await recordsApi.uploadLocalFootprints({ records: local, ownerKey: 'user-a' });
    assert.equal(res.ok, false);
    assert.equal(server.records.length, 0);
    assert.equal(getLocal().length, 4);
  });

  await it('P2-7 换账号登录时不迁移上一个账号的私有足迹', async () => {
    reset('user-b');
    const syncedByA = localRecords(2, 'user-a');
    const nowB = localRecords(2, 'user-b');
    setLocal(syncedByA.concat(nowB));

    const res = await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-b' });
    assert.equal(res.uploaded, 2, '只上传属于 user-b 的 2 条');
    assert.equal(server.records.length, 2);
    assert.equal(getLocal().length, 4, '别人的记录留在本地，不上传也不删除');
  });

  await it('P2-10 游客期足迹（ownerKey=guest）不会被任何账号自动上传', async () => {
    reset('user-a');
    const guest = localRecords(3).map((r) => Object.assign({}, r, { ownerKey: 'guest' }));
    setLocal(guest);

    const res = await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-a' });
    assert.equal(res.uploaded, 0, '游客记录归属未确认到账号，不上传');
    assert.equal(server.records.length, 0);
    assert.equal(getLocal().length, 3, '游客记录完整保留');
    assert.equal(getLocal().every((r) => r.ownerKey === 'guest'), true, '归属不被改写');
  });

  await it('P2-11 归属未知的旧记录（无 ownerKey）不会被自动上传', async () => {
    reset('user-a');
    const legacy = localRecords(2); // 无 ownerKey，模拟修复前的历史记录
    setLocal(legacy);

    const res = await recordsApi.uploadLocalFootprints({ records: getLocal(), ownerKey: 'user-a' });
    assert.equal(res.uploaded, 0);
    assert.equal(res.unattributed, 2, '统计到 2 条归属未知');
    assert.equal(server.records.length, 0);
    assert.equal(getLocal().length, 2, '旧记录不删除');
    assert.equal(getLocal().every((r) => !r.ownerKey), true, '不猜测归属、不写 ownerKey');
  });

  await it('P2-12 未登录（无有效会话）时批量上传直接跳过，不发任何请求', async () => {
    reset('user-a');
    storage.delete('pm_token');
    storage.delete('pm_user');
    const local = localRecords(2, 'user-a');
    setLocal(local);
    server.posts = 0;
    server.gets = 0;

    const res = await recordsApi.uploadLocalFootprints({ records: local, scope: 'guest' });
    assert.equal(res.ok, false);
    assert.equal(res.uploaded, 0);
    assert.equal(server.posts + server.gets, 0, '游客不上传也不拉取');
    assert.equal(getLocal().length, 2);
  });

  await it('P2-8 登录后新产生的足迹仍实时上传（带凭证时 verified=true）', async () => {
    reset('user-a');
    const record = {
      id: 'footprint_live_' + Date.now(),
      date: '2026-11-13',
      activityId: 'act-01',
      activityTitle: '实时打卡',
      durationMinutes: 6,
      totalCount: 1,
      timestamp: Date.now(),
      sessionId: 'pms_live_1',
    };
    const res = await recordsApi.createRecord(record);
    assert.equal(res.ok, true);
    assert.equal(res.data.verified, true);
    assert.equal(server.records.length, 1);
    assert.equal(server.records[0].sessionId, 'pms_live_1');
  });

  await it('P2-9 游客（无 token）状态不产生上传成功假象', async () => {
    reset('user-a');
    storage.delete('pm_token');
    storage.delete('pm_user');
    const local = localRecords(2);
    setLocal(local);
    assert.equal(auth.getToken(), '', '游客没有 token');

    const res = await recordsApi.uploadLocalFootprints({ records: local, ownerKey: '' });
    assert.equal(res.ok, false, '登录不可用时不能声称迁移成功');
    assert.equal(getLocal().length, 2, '本地记录保持不变');
  });

  console.log('\n结果：' + passed + ' 通过，' + failures.length + ' 失败');
  if (failures.length > 0) {
    for (const f of failures) console.log('- ' + f.name + ': ' + (f.error && f.error.stack));
    process.exit(1);
  }
})();
