/**
 * 云端保存授权与上传字段最小化测试
 *
 * 锁定三条产品规则：
 *   1. cloud-consent 默认未授权；grant/revoke 生效；按账号分区隔离；游客不接受授权
 *   2. toServerPayload 在 verifyOnly=true 时只上传邀请核验必需字段，
 *      不含 mood / coverImage / totalCount / durationMinutes 等完整足迹体验字段
 *   3. verifyOnly=false（已授权）时仍上传完整字段，保持历史行为不变
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

/* ---------- 纯函数：toServerPayload ---------- */
function loadRecordsApi() {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (p) => {
      const s = String(p);
      if (s.indexOf('config/env') >= 0) return { API_PREFIX: '/api/public' };
      if (s.indexOf('user-request') >= 0) return { userRequest: () => Promise.resolve({ ok: false }) };
      if (s.indexOf('asset-url') >= 0) return { resolveAssetUrl: (x) => x };
      if (s.indexOf('account-scope') >= 0) return { getScope: () => 'guest', toScope: (x) => x, isGuestScope: () => true };
      if (s.indexOf('auth') >= 0) return { getSession: () => ({ loggedIn: false }) };
      return {};
    },
    console, Date, Math, Number, String, Object, Array,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'utils/records-api.js'), 'utf8'), sandbox, { filename: 'records-api.js' });
  return mod.exports;
}

const recordsApi = loadRecordsApi();

const FULL_RECORD = {
  id: 'footprint_123',
  activityId: 'A001',
  activityTitle: '拍手游戏',
  durationMinutes: 5,
  durationSeconds: 300,
  totalCount: 2,
  mood: '😊 开心',
  coverImage: 'cover.png',
  date: '2026-11-18',
  sessionId: 'pms_session_1',
};

test('verifyOnly=true：只包含邀请核验必需字段', () => {
  const payload = recordsApi.toServerPayload(FULL_RECORD, { verifyOnly: true });
  assert.equal(payload.activityTitle, '拍手游戏', '活动标题保留（后端必填）');
  assert.equal(payload.activityId, 'A001');
  assert.equal(payload.playedAt !== undefined, true, '打卡日期必需');
  assert.equal(payload.elapsedSeconds, 300, '时长秒数是有效参与核验的必需数据');
  assert.equal(payload.legacyId, 'footprint_123', '幂等键必需');
  assert.equal(payload.sessionId, 'pms_session_1', '参与凭证必需');
  // 完整足迹体验字段必须缺席
  assert.equal('mood' in payload, false, '未授权不得上传心情');
  assert.equal('coverImage' in payload, false, '未授权不得上传封面');
  assert.equal('totalCount' in payload, false, '未授权不得上传完成次数');
  assert.equal('durationMinutes' in payload, false, '未授权不得上传展示时长（分钟）');
});

test('verifyOnly=false：上传完整字段，历史行为不变', () => {
  const payload = recordsApi.toServerPayload(FULL_RECORD, { verifyOnly: false });
  assert.equal(payload.mood, '😊 开心');
  assert.equal(payload.coverImage, 'cover.png');
  assert.equal(payload.totalCount, 2);
  assert.equal(payload.durationMinutes, 5);
  assert.equal(payload.elapsedSeconds, 300);
});

test('verifyOnly 缺省：默认按完整字段上传（向后兼容旧调用）', () => {
  const payload = recordsApi.toServerPayload(FULL_RECORD);
  assert.equal('mood' in payload, true, '不传 options 时保持旧行为');
  assert.equal('coverImage' in payload, true);
});

/* ---------- cloud-consent：授权状态与隔离 ---------- */
function makeStorage() {
  const map = {};
  return {
    getStorageSync: (k) => (k in map ? map[k] : ''),
    setStorageSync: (k, v) => { map[k] = v; },
    removeStorageSync: (k) => { delete map[k]; },
    _map: map,
  };
}

function loadConsent(storage, sessionRef) {
  const wx = Object.assign({}, storage, {
    getStorageSync: storage.getStorageSync,
    setStorageSync: storage.setStorageSync,
    removeStorageSync: storage.removeStorageSync,
  });
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (p) => {
      if (String(p).indexOf('account-scope') >= 0) {
        const readMap = (key) => {
          const raw = storage.getStorageSync(key);
          return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        };
        return {
          getScope: () => sessionRef.scope,
          isGuestScope: (s) => !s || s === 'guest',
          readScoped: (key, scopeKey) => {
            const map = readMap(key);
            const k = scopeKey || sessionRef.scope;
            return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null;
          },
          writeScoped: (key, scopeKey, value) => {
            const map = readMap(key);
            map[scopeKey || sessionRef.scope] = value;
            storage.setStorageSync(key, map);
            return true;
          },
          removeScoped: (key, scopeKey) => {
            const map = readMap(key);
            delete map[scopeKey || sessionRef.scope];
            storage.setStorageSync(key, map);
            return true;
          },
        };
      }
      return {};
    },
    console, Date, Math, Number, String, Object, Array,
    wx,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'utils/cloud-consent.js'), 'utf8'), sandbox, { filename: 'cloud-consent.js' });
  return mod.exports;
}

test('cloud-consent：默认未授权，grant 后开启，revoke 后关闭', () => {
  const storage = makeStorage();
  const sessionRef = { scope: 'u:userA' };
  const c = loadConsent(storage, sessionRef);
  assert.equal(c.isCloudSaveEnabled(), false, '默认未授权');
  assert.equal(c.getConsent().enabled, false);

  const g = c.grant();
  assert.equal(g.ok, true);
  assert.equal(c.isCloudSaveEnabled(), true, 'grant 后开启（含儿童监护人同意）');

  c.revoke();
  assert.equal(c.isCloudSaveEnabled(), false, 'revoke 后关闭');
});

test('cloud-consent：游客不接受云端授权', () => {
  const storage = makeStorage();
  const sessionRef = { scope: 'guest' };
  const c = loadConsent(storage, sessionRef);
  const g = c.grant();
  assert.equal(g.ok, false, '游客态不能授权云端保存');
  assert.equal(g.reason, 'guest');
});

test('cloud-consent：不同账号授权状态互相隔离', () => {
  const storage = makeStorage();
  const scopeRef = { scope: 'u:userA' };
  const cA = loadConsent(storage, scopeRef);
  cA.grant();
  assert.equal(cA.isCloudSaveEnabled(), true);

  // 切到账号 B
  scopeRef.scope = 'u:userB';
  const cB = loadConsent(storage, scopeRef);
  assert.equal(cB.isCloudSaveEnabled(), false, '账号 B 不继承账号 A 的授权');

  // 切回账号 A 仍保持授权（写在新 storage map 上，重载看到一致结果）
  scopeRef.scope = 'u:userA';
  const cA2 = loadConsent(storage, scopeRef);
  assert.equal(cA2.isCloudSaveEnabled(), true, '账号 A 授权不受账号 B 影响');
});
