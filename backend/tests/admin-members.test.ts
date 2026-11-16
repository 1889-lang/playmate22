/**
 * 会员管理接口测试（本地隔离，不连真实数据库）
 *
 * 覆盖：会员列表筛选与口径 / 会员详情 / 人工补偿入口（super_admin 权限 + 审计 + 不实际发放）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import {
  setMemberOpsFactoryForTest,
  type MemberDetail,
  type MemberListFilter,
  type MemberListRow,
  type MemberOps,
} from '../src/lib/member-data.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

/* ---------------- 内存数据面 ---------------- */

interface MemberStore {
  rows: MemberListRow[];
  details: Map<string, MemberDetail>;
  captured: { listFilter?: MemberListFilter; detailUserId?: string; writes: unknown[] };
}

function makeMemoryOps(store: MemberStore): MemberOps {
  return {
    async listMembers(filter) {
      store.captured.listFilter = { ...filter };
      let rows = store.rows;
      if (filter.keyword) {
        rows = rows.filter((r) => r.userId === filter.keyword || r.openId.includes(filter.keyword!));
      }
      if (filter.memberStatus) {
        rows = rows.filter((r) => {
          if (filter.memberStatus === 'active') return r.isActiveMember;
          if (filter.memberStatus === 'expired') {
            return !r.isActiveMember && r.membershipExpiresAt !== null;
          }
          return r.membershipExpiresAt === null;
        });
      }
      return {
        rows: rows.slice(filter.skip, filter.skip + filter.take),
        total: rows.length,
      };
    },
    async getMemberDetail(userId) {
      store.captured.detailUserId = userId;
      return store.details.get(userId) ?? null;
    },
  };
}

/* ---------------- 脚手架 ---------------- */

const NOW = new Date('2026-11-16T08:00:00Z');

function makeRow(partial: Partial<MemberListRow>): MemberListRow {
  return {
    userId: 'user-1',
    openId: 'oX-123',
    userStatus: 'active',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    membershipStartsAt: null,
    membershipExpiresAt: null,
    membershipSource: null,
    membershipEntitlementStatus: null,
    isActiveMember: false,
    grantCount: 0,
    totalGrantDays: 0,
    lastGrantAt: null,
    ...partial,
  };
}

async function withStore(
  store: MemberStore,
  fn: (app: FastifyInstance) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  __setPrismaForTest({} as unknown as PrismaClient);
  setMemberOpsFactoryForTest(() => makeMemoryOps(store));
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setMemberOpsFactoryForTest(null);
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function adminAuth(
  app: FastifyInstance,
  role: 'admin' | 'super_admin' = 'admin',
): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role, typ: 'admin' })}`,
  };
}

/* ---------------- 认证 ---------------- */

test('会员列表/详情未携带令牌一律 401', async () => {
  await withStore({ rows: [], details: new Map(), captured: { writes: [] } }, async (app) => {
    for (const url of ['/api/admin/members', '/api/admin/members/user-1']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 401);
      assert.equal((res.json() as { code: string }).code, 'UNAUTHORIZED');
    }
  });
});

/* ---------------- 会员列表 ---------------- */

test('会员列表：返回会员状态/来源/发放汇总，筛选参数透传给数据层', async () => {
  const store: MemberStore = {
    captured: { writes: [] },
    rows: [
      makeRow({
        userId: 'user-active',
        isActiveMember: true,
        membershipStartsAt: new Date('2026-11-10T00:00:00Z'),
        membershipExpiresAt: new Date('2026-12-10T00:00:00Z'),
        membershipSource: 'redeem',
        membershipEntitlementStatus: 'active',
        grantCount: 1,
        totalGrantDays: 30,
        lastGrantAt: new Date('2026-11-10T00:00:00Z'),
      }),
      makeRow({ userId: 'user-none' }),
    ],
    details: new Map(),
  };
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/members?page=1&pageSize=10',
      headers: adminAuth(app),
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { items: MemberListRow[]; total: number; page: number };
    assert.equal(body.total, 2);
    assert.equal(body.page, 1);
    assert.equal(body.items.length, 2);
    const active = body.items.find((i) => i.userId === 'user-active');
    assert.ok(active);
    assert.equal(active.isActiveMember, true);
    assert.equal(active.membershipSource, 'redeem');
    assert.equal(active.totalGrantDays, 30);
    // 数据层收到 now（口径统一）与分页参数
    assert.ok(store.captured.listFilter?.now instanceof Date);
    assert.equal(store.captured.listFilter?.skip, 0);
    assert.equal(store.captured.listFilter?.take, 10);

    await app.inject({
      method: 'GET',
      url: '/api/admin/members?memberStatus=active&keyword=abc',
      headers: adminAuth(app),
    });
    assert.equal(store.captured.listFilter?.memberStatus, 'active');
    assert.equal(store.captured.listFilter?.keyword, 'abc');

    // 非法 memberStatus 被 schema 拒绝
    const bad = await app.inject({
      method: 'GET',
      url: '/api/admin/members?memberStatus=whatever',
      headers: adminAuth(app),
    });
    assert.equal(bad.statusCode, 400);
  });
});

/* ---------------- 会员详情 ---------------- */

test('会员详情：返回权益列表与发放流水；不存在返回 404', async () => {
  const store: MemberStore = {
    captured: { writes: [] },
    rows: [],
    details: new Map([
      [
        'user-1',
        {
          user: { id: 'user-1', openId: 'oX-123', status: 'active', createdAt: new Date('2026-01-01T00:00:00Z') },
          entitlements: [
            {
              id: 'ue-1',
              type: 'membership',
              themeId: null,
              source: 'redeem',
              status: 'active',
              startsAt: NOW,
              expiresAt: new Date('2026-12-01T00:00:00Z'),
              createdAt: NOW,
            },
          ],
          grants: [
            {
              id: 'vg-1',
              source: 'redeem',
              role: null,
              relatedRecordId: 'redeem:PM-AB2C-D3EF-GH45',
              days: 30,
              beforeExpireAt: null,
              afterExpireAt: new Date('2026-12-01T00:00:00Z'),
              createdAt: NOW,
            },
          ],
        },
      ],
    ]),
  };
  await withStore(store, async (app) => {
    const ok = await app.inject({ method: 'GET', url: '/api/admin/members/user-1', headers: adminAuth(app) });
    assert.equal(ok.statusCode, 200, ok.body);
    const body = ok.json() as MemberDetail;
    assert.equal(body.user.id, 'user-1');
    assert.equal(body.entitlements.length, 1);
    assert.equal(body.entitlements[0]?.source, 'redeem');
    assert.equal(body.grants[0]?.relatedRecordId, 'redeem:PM-AB2C-D3EF-GH45');

    const missing = await app.inject({
      method: 'GET',
      url: '/api/admin/members/no-such-user',
      headers: adminAuth(app),
    });
    assert.equal(missing.statusCode, 404);
    assert.equal((missing.json() as { code: string }).code, 'NOT_FOUND');
  });
});

/* ---------------- 人工补偿入口 ---------------- */

const compensatePayload = { days: 7, reason: '客诉补偿：兑换码异常' };

test('人工补偿：普通 admin 返回 403（仅 super_admin）', async () => {
  await withStore({ rows: [], details: new Map(), captured: { writes: [] } }, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/members/user-1/compensate',
      headers: adminAuth(app, 'admin'),
      payload: compensatePayload,
    });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { code: string }).code, 'FORBIDDEN');
  });
});

test('人工补偿：super_admin 但开关未开启 → 409，且不触发任何数据写入', async () => {
  const store: MemberStore = { rows: [], details: new Map(), captured: { writes: [] } };
  const ops = makeMemoryOps(store);
  const writeSpy = (...args: unknown[]): number => {
    store.captured.writes.push(args);
    return 0;
  };
  const fakePrisma = {
    $executeRaw: writeSpy,
    $queryRaw: async () => [],
  } as unknown as PrismaClient;

  __setPrismaForTest(fakePrisma);
  setMemberOpsFactoryForTest(() => ops);
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/members/user-1/compensate',
      headers: adminAuth(app, 'super_admin'),
      payload: compensatePayload,
    });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { code: string };
    assert.equal(body.code, 'COMPENSATION_DISABLED');
    assert.equal(store.captured.writes.length, 0, '不得有任何数据库写入');
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setMemberOpsFactoryForTest(null);
  }
});

test('人工补偿：参数校验（days 越界 / reason 缺失 → 400）', async () => {
  await withStore({ rows: [], details: new Map(), captured: { writes: [] } }, async (app) => {
    const cases: Array<Record<string, unknown>> = [
      { days: 0, reason: 'x' },
      { days: 3651, reason: 'x' },
      { days: 7 },
      { reason: '只有原因' },
      {},
    ];
    for (const payload of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/members/user-1/compensate',
        headers: adminAuth(app, 'super_admin'),
        payload,
      });
      assert.equal(res.statusCode, 400, `${JSON.stringify(payload)} 应返回 400`);
      assert.equal((res.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
  });
});
