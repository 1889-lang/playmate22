/**
 * 活动收费配置与参与权限测试
 *
 * 规则矩阵（服务端唯一判定，前端只做展示）：
 *   未审核通过 → 任何人不可参与
 *   free       → 会员/非会员均可
 *   vip        → 需要有效会员；收费字段为空（历史数据待配置）按 vip 兜底
 *   theme      → 需要该主题的单主题权益；会员不能替代购买
 *
 * 同时验证：直接调用凭证/打卡接口无法绕过；历史迁移（legacyId）例外但不判有效。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import {
  evaluateActivityAccess,
  normalizePricingType,
  effectivePricingType,
  pricingLabel,
  ACCESS_CODE,
  type ActivityAccessSubject,
} from '../src/lib/activity-pricing.js';
import {
  setInviteOpsFactoryForTest,
  type ActivitySessionRow,
  type InviteOps,
  type InviteRewardTaskRow,
} from '../src/lib/invite-data.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const past = (days: number) => new Date(NOW - days * DAY);
const future = (days: number) => new Date(NOW + days * DAY);

/* ============ 一、纯判定函数 ============ */

const guest = { hasMembership: false, unlockedThemeIds: new Set<string>() };
const memberEff = { hasMembership: true, unlockedThemeIds: new Set<string>() };
const themeEff = (themeId: string) => ({ hasMembership: false, unlockedThemeIds: new Set([themeId]) });

const base: ActivityAccessSubject = { id: 'act-01', reviewStatus: 'approved', pricingType: 'free' };

test('权限1：未审核通过活动，会员与非会员都不可参与', () => {
  for (const eff of [guest, memberEff, themeEff('theme-a')]) {
    const r = evaluateActivityAccess({ ...base, reviewStatus: 'pending_safety_audit' }, eff);
    assert.equal(r.allowed, false);
    assert.equal(r.code, ACCESS_CODE.NOT_AVAILABLE);
  }
});

test('权限2：免费活动会员与非会员均可参与', () => {
  assert.equal(evaluateActivityAccess({ ...base, pricingType: 'free' }, guest).allowed, true);
  assert.equal(evaluateActivityAccess({ ...base, pricingType: 'free' }, memberEff).allowed, true);
});

test('权限3：会员专享活动——非会员拒绝（MEMBERSHIP_REQUIRED），会员放行', () => {
  const denied = evaluateActivityAccess({ ...base, pricingType: 'vip' }, guest);
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, ACCESS_CODE.MEMBERSHIP_REQUIRED);
  const allowed = evaluateActivityAccess({ ...base, pricingType: 'vip' }, memberEff);
  assert.equal(allowed.allowed, true);
});

test('权限4：历史数据收费字段为空时按 vip 兜底，绝不当免费', () => {
  const r = evaluateActivityAccess({ ...base, pricingType: null }, guest);
  assert.equal(r.allowed, false, '非会员不能参与待配置活动');
  assert.equal(r.code, ACCESS_CODE.MEMBERSHIP_REQUIRED);
  assert.equal(r.pricingConfigured, false);
  assert.equal(r.pricingType, 'vip');
  assert.equal(evaluateActivityAccess({ ...base, pricingType: null }, memberEff).allowed, true, '会员可参与，避免线上全量不可用');
  assert.equal(effectivePricingType('bogus'), 'vip');
  assert.equal(normalizePricingType('bogus'), null);
  assert.equal(pricingLabel(null), '待配置');
});

test('权限5：付费主题活动——会员不自动解锁，必须持有对应主题权益', () => {
  const subject: ActivityAccessSubject = { ...base, pricingType: 'theme', pricingThemeId: 'theme-a' };
  assert.equal(evaluateActivityAccess(subject, guest).allowed, false);
  const memberDenied = evaluateActivityAccess(subject, memberEff);
  assert.equal(memberDenied.allowed, false, '会员不能替代主题购买');
  assert.equal(memberDenied.code, ACCESS_CODE.THEME_PURCHASE_REQUIRED);
  assert.equal(evaluateActivityAccess(subject, themeEff('theme-a')).allowed, true, '已购主题用户可参与');
  assert.equal(evaluateActivityAccess(subject, themeEff('theme-b')).allowed, false, '主题权益不能串用');
});

test('权限6：theme 类型缺主题 ID → 明确拒绝，不放行', () => {
  const r = evaluateActivityAccess({ ...base, pricingType: 'theme', pricingThemeId: null }, themeEff('theme-a'));
  assert.equal(r.allowed, false);
  assert.equal(r.code, ACCESS_CODE.THEME_PURCHASE_REQUIRED);
});

/* ============ 二、接口层：凭证与打卡不能绕过 ============ */

interface FakeActivityRow {
  id: string;
  title: string;
  duration?: string;
  reviewStatus: string;
  pricingType?: string | null;
  pricingThemeId?: string | null;
}

interface EntitlementRow {
  type: 'membership' | 'theme';
  themeId?: string | null;
  status: string;
  startsAt: Date;
  expiresAt: Date | null;
}

const memberEnt = (): EntitlementRow => ({
  type: 'membership', themeId: null, status: 'active', startsAt: past(1), expiresAt: future(30),
});
const themeEnt = (themeId: string): EntitlementRow => ({
  type: 'theme', themeId, status: 'active', startsAt: past(1), expiresAt: null,
});

function fakePrisma(opts: {
  activities: Record<string, FakeActivityRow>;
  entitlements?: EntitlementRow[];
}) {
  return {
    userEntitlement: {
      findMany: async () => opts.entitlements ?? [],
    },
    activity: {
      findUnique: async ({ where }: { where: { id: string } }) => opts.activities[where.id] ?? null,
      findMany: async () => [],
      count: async () => 0,
    },
    activityRecord: {
      findUnique: async () => null,
      findMany: async () => [],
      count: async () => 0,
      create: async ({ data }: { data: Record<string, unknown> }) => ({ ...data, id: 'pmr_test' }),
    },
  } as unknown as PrismaClient;
}

/** 内存凭证访问层（与 invite.test 的语义一致，仅保留本测试需要的部分） */
function memorySessionOps(store: { sessions: ActivitySessionRow[] }): InviteOps {
  return {
    session: {
      async create(row: { id: string; userId: string; activityId: string; startedAt: Date; expiresAt: Date; minSeconds: number }) {
        store.sessions.push({
          id: row.id,
          userId: row.userId,
          activityId: row.activityId,
          startedAt: row.startedAt,
          expiresAt: row.expiresAt,
          minSeconds: row.minSeconds,
          consumedAt: null,
          verified: false,
          elapsedSeconds: null,
          recordId: null,
        });
      },
      async findOpen(userId: string, activityId: string, now: Date) {
        const found = store.sessions.find(
          (s) => s.userId === userId && s.activityId === activityId && s.consumedAt === null && s.expiresAt.getTime() > now.getTime(),
        );
        return found ?? null;
      },
      async findById(id: string) {
        return store.sessions.find((s) => s.id === id) ?? null;
      },
      async consume(id: string, data: { consumedAt: Date; verified: boolean; elapsedSeconds: number; recordId: string }) {
        const row = store.sessions.find((s) => s.id === id);
        if (!row || row.consumedAt) return false;
        row.consumedAt = data.consumedAt;
        row.verified = data.verified;
        row.elapsedSeconds = data.elapsedSeconds;
        row.recordId = data.recordId;
        return true;
      },
      async listVerifiedDays(): Promise<string[]> {
        return [];
      },
    },
    rewardTask: {
      async enqueue(): Promise<void> {},
      async listDue(): Promise<InviteRewardTaskRow[]> { return []; },
      async claim(): Promise<boolean> { return false; },
      async listByInviter(): Promise<InviteRewardTaskRow[]> { return []; },
      async listByInviteRecords(): Promise<InviteRewardTaskRow[]> { return []; },
      async mark(): Promise<void> {},
      async countPending(): Promise<number> { return 0; },
    },
  } as unknown as InviteOps;
}

function userToken(app: FastifyInstance, sub: string): string {
  return app.jwt.sign({ sub, typ: 'user' });
}
function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

const ACTIVITIES: Record<string, FakeActivityRow> = {
  'act-free': { id: 'act-free', title: '免费活动', duration: '5-8分钟', reviewStatus: 'approved', pricingType: 'free' },
  'act-vip': { id: 'act-vip', title: '会员活动', duration: '5-8分钟', reviewStatus: 'approved', pricingType: 'vip' },
  'act-theme': { id: 'act-theme', title: '主题活动', duration: '5-8分钟', reviewStatus: 'approved', pricingType: 'theme', pricingThemeId: 'theme-a' },
  'act-legacy': { id: 'act-legacy', title: '待配置活动', duration: '5-8分钟', reviewStatus: 'approved' },
  'act-pending': { id: 'act-pending', title: '待审活动', duration: '5-8分钟', reviewStatus: 'pending_safety_audit', pricingType: 'free' },
};

const sessionStore = { sessions: [] as ActivitySessionRow[] };

test('权限7：非会员直接调用凭证 API 无法参与会员活动', async () => {
  setInviteOpsFactoryForTest(() => memorySessionOps(sessionStore));
  __setPrismaForTest(fakePrisma({ activities: ACTIVITIES }));
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-1')),
      payload: { activityId: 'act-vip', fresh: true },
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { code: string }).code, ACCESS_CODE.MEMBERSHIP_REQUIRED);
    assert.equal(sessionStore.sessions.length, 0, '不得签发凭证');
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
  }
});

test('权限8：会员可以直接参与会员活动（正常签发凭证）', async () => {
  setInviteOpsFactoryForTest(() => memorySessionOps(sessionStore));
  __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [memberEnt()] }));
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-member')),
      payload: { activityId: 'act-vip', fresh: true },
    });
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { reused: boolean }).reused, false);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
  }
});

test('权限9：付费主题活动——会员没有主题权益不能签发凭证，已购主题用户可以', async () => {
  sessionStore.sessions.length = 0;
  setInviteOpsFactoryForTest(() => memorySessionOps(sessionStore));
  const app = await buildApp();
  try {
    // 会员（无主题权益）
    __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [memberEnt()] }));
    const denied = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-member')),
      payload: { activityId: 'act-theme', fresh: true },
    });
    assert.equal(denied.statusCode, 403);
    assert.equal((denied.json() as { code: string }).code, ACCESS_CODE.THEME_PURCHASE_REQUIRED);

    // 只有单主题权益的用户
    __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [themeEnt('theme-a')] }));
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-theme')),
      payload: { activityId: 'act-theme', fresh: true },
    });
    assert.equal(allowed.statusCode, 200);

    // 其他主题的权益不能串用
    __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [themeEnt('theme-b')] }));
    const cross = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-other-theme')),
      payload: { activityId: 'act-theme', fresh: true },
    });
    assert.equal(cross.statusCode, 403);
    assert.equal(sessionStore.sessions.length, 1, '只有已购主题那次成功签发');
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
  }
});

test('权限10：未审核活动不能签发凭证（原有安全约束保持）', async () => {
  setInviteOpsFactoryForTest(() => memorySessionOps(sessionStore));
  __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [memberEnt()] }));
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(userToken(app, 'user-member')),
      payload: { activityId: 'act-pending', fresh: true },
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { code: string }).code, ACCESS_CODE.NOT_AVAILABLE);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
  }
});

test('权限11：直接调用打卡接口不能给会员活动造记录；历史迁移（legacyId）例外', async () => {
  setInviteOpsFactoryForTest(() => memorySessionOps(sessionStore));
  __setPrismaForTest(fakePrisma({ activities: ACTIVITIES, entitlements: [] }));
  const app = await buildApp();
  try {
    // 新记录：无凭证 + vip 活动 → 403
    const denied = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(userToken(app, 'user-1')),
      payload: { activityId: 'act-vip', activityTitle: '会员活动' },
    });
    assert.equal(denied.statusCode, 403);
    assert.equal((denied.json() as { code: string }).code, ACCESS_CODE.MEMBERSHIP_REQUIRED);

    // 历史迁移：带 legacyId 的既有本地足迹允许写入，但不判有效
    const migrated = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(userToken(app, 'user-1')),
      payload: { activityId: 'act-vip', activityTitle: '会员活动', legacyId: 'footprint_legacy_1' },
    });
    assert.equal(migrated.statusCode, 200);
    assert.equal((migrated.json() as { verified: boolean }).verified, false, '迁移记录不算有效游戏使用');
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
  }
});
