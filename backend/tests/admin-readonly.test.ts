import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import type { AdminJwtPayload } from '../src/plugins/auth.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const ENDPOINTS = [
  '/api/admin/users',
  '/api/admin/babies',
  '/api/admin/activities',
  '/api/admin/activities/act-01',
  '/api/admin/records',
  '/api/admin/feedback',
];

function adminToken(app: FastifyInstance): string {
  return app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' });
}

function nonAdminToken(app: FastifyInstance): string {
  // 模拟小程序用户令牌：typ 不是 admin
  const payload = { sub: 'user-1', username: 'user', role: 'admin', typ: 'user' };
  return app.jwt.sign(payload as unknown as AdminJwtPayload);
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

interface CallLog {
  [key: string]: unknown;
}

/** 构造最小 Prisma 替身，仅用于验证查询参数构造与字段映射 */
function fakePrisma(overrides: Record<string, unknown>): PrismaClient {
  const emptyModel = {
    findMany: async () => [],
    findUnique: async () => null,
    count: async () => 0,
  };
  return {
    user: emptyModel,
    baby: emptyModel,
    activity: emptyModel,
    activityRecord: emptyModel,
    feedback: emptyModel,
    ...overrides,
  } as unknown as PrismaClient;
}

test('未携带令牌时 6 个只读接口全部返回 401', async () => {
  const app = await buildApp();
  try {
    for (const url of ENDPOINTS) {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 401, `${url} 应返回 401，实际 ${response.statusCode}`);
      const body = response.json() as { code: string };
      assert.equal(body.code, 'UNAUTHORIZED', `${url} 错误码异常`);
    }
  } finally {
    await app.close();
  }
});

test('非管理员令牌（typ!=admin）返回 403', async () => {
  const app = await buildApp();
  try {
    const token = nonAdminToken(app);
    for (const url of ENDPOINTS) {
      const response = await app.inject({ method: 'GET', url, headers: auth(token) });
      assert.equal(response.statusCode, 403, `${url} 应返回 403，实际 ${response.statusCode}`);
      const body = response.json() as { code: string };
      assert.equal(body.code, 'FORBIDDEN', `${url} 错误码异常`);
    }
  } finally {
    await app.close();
  }
});

test('非法分页参数返回 400 VALIDATION_ERROR', async () => {
  const app = await buildApp();
  try {
    const token = adminToken(app);
    const cases = ['?page=0', '?page=abc', '?pageSize=0', '?pageSize=101'];
    for (const query of cases) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/admin/users${query}`,
        headers: auth(token),
      });
      assert.equal(response.statusCode, 400, `${query} 应返回 400，实际 ${response.statusCode}`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
  } finally {
    await app.close();
  }
});

test('未声明的额外查询参数按 Fastify 默认策略被剥离（与 public/activities 行为一致）', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      user: {
        findMany: async (args: unknown) => {
          captured.findMany = args;
          return [];
        },
        count: async () => 0,
      },
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/users?unexpected=1&page=1',
      headers: auth(adminToken(app)),
    });
    assert.equal(response.statusCode, 200);
    const args = captured.findMany as { where: unknown };
    assert.deepEqual(args.where, {});
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('非法枚举与非法日期格式返回 400', async () => {
  const app = await buildApp();
  try {
    const token = adminToken(app);
    const cases = [
      '/api/admin/users?status=unknown',
      '/api/admin/activities?reviewStatus=rejected',
      '/api/admin/feedback?status=done',
      '/api/admin/feedback?type=praise',
      '/api/admin/records?dateFrom=2026-13-99',
      '/api/admin/users?keyword=' + 'x'.repeat(65),
    ];
    for (const url of cases) {
      const response = await app.inject({ method: 'GET', url, headers: auth(token) });
      assert.equal(response.statusCode, 400, `${url} 应返回 400，实际 ${response.statusCode}`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
  } finally {
    await app.close();
  }
});

test('数据库未配置时返回 503 DATABASE_UNAVAILABLE', async () => {
  __setPrismaForTest(null);
  const app = await buildApp();
  try {
    const token = adminToken(app);
    for (const url of ENDPOINTS) {
      const response = await app.inject({ method: 'GET', url, headers: auth(token) });
      assert.equal(response.statusCode, 503, `${url} 应返回 503，实际 ${response.statusCode}`);
      assert.equal((response.json() as { code: string }).code, 'DATABASE_UNAVAILABLE');
    }
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/users：keyword 走 id 精确 OR openId 包含，分页与字段映射正确', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      user: {
        findMany: async (args: unknown) => {
          captured.findMany = args;
          return [
            {
              id: 'u1',
              openId: 'o_abc',
              unionId: null,
              status: 'active',
              createdAt: new Date('2026-01-02T03:04:05.000Z'),
            },
          ];
        },
        count: async (args: unknown) => {
          captured.count = args;
          return 1;
        },
      },
    }),
  );

  const app = await buildApp();
  try {
    const token = adminToken(app);
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/users?keyword=o_abc&status=active&page=2&pageSize=5',
      headers: auth(token),
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      items: Array<Record<string, unknown>>;
      total: number;
      page: number;
      pageSize: number;
    };
    assert.equal(body.page, 2);
    assert.equal(body.pageSize, 5);
    assert.equal(body.total, 1);
    assert.deepEqual(Object.keys(body.items[0] ?? {}).sort(), [
      'createdAt',
      'id',
      'openId',
      'status',
      'unionId',
    ]);

    const args = captured.findMany as {
      where: Record<string, unknown>;
      skip: number;
      take: number;
      orderBy: unknown;
      select: Record<string, boolean>;
    };
    assert.deepEqual(args.where, {
      OR: [{ id: 'o_abc' }, { openId: { contains: 'o_abc' } }],
      status: 'active',
    });
    assert.equal(args.skip, 5);
    assert.equal(args.take, 5);
    assert.deepEqual(args.orderBy, [{ createdAt: 'desc' }, { id: 'asc' }]);
    assert.equal(args.select.passwordHash, undefined);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/babies：只附带 userOpenId，不泄露其他用户字段', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      baby: {
        findMany: async (args: unknown) => {
          captured.findMany = args;
          return [
            {
              id: 'b1',
              userId: 'u1',
              nickname: '小满',
              birthday: null,
              createdAt: new Date('2026-02-01T00:00:00.000Z'),
              user: { openId: 'o_abc' },
            },
          ];
        },
        count: async () => 1,
      },
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/babies?keyword=小满',
      headers: auth(adminToken(app)),
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { items: Array<Record<string, unknown>> };
    assert.deepEqual(Object.keys(body.items[0] ?? {}).sort(), [
      'birthday',
      'createdAt',
      'id',
      'nickname',
      'userId',
      'userOpenId',
    ]);
    assert.equal(body.items[0]?.userOpenId, 'o_abc');
    assert.equal(body.items[0]?.birthday, null);
    assert.equal(body.items[0]?.user, undefined);
    assert.deepEqual(captured.findMany && (captured.findMany as { where: unknown }).where, {
      OR: [{ nickname: { contains: '小满' } }, { userId: '小满' }],
    });
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/activities：筛选条件与排序确定性、字段不含内容大字段', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      activity: {
        findMany: async (args: unknown) => {
          // 列表接口会调用两次 findMany（列表 + 收费配置批量读取），只捕获第一次（列表查询）
          if (!captured.findMany) captured.findMany = args;
          return [
            {
              id: 'act-01',
              title: '彩色纸条沙沙响',
              subtitle: null,
              ageRange: '6-8个月',
              category: '感官认知',
              duration: '5-8分钟',
              coverImage: '/a.png',
              isReviewed: true,
              reviewStatus: 'approved',
              auditReason: null,
              accentColor: 'sage',
              isVip: false,
              updatedAt: new Date('2026-03-01T00:00:00.000Z'),
            },
          ];
        },
        count: async () => 1,
      },
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/activities?keyword=纸条&reviewStatus=approved&ageRange=6-8个月&category=感官认知',
      headers: auth(adminToken(app)),
    });
    assert.equal(response.statusCode, 200);
    const args = captured.findMany as { where: unknown; orderBy: unknown };
    assert.deepEqual(args.where, {
      title: { contains: '纸条' },
      reviewStatus: 'approved',
      ageRange: '6-8个月',
      category: '感官认知',
    });
    assert.deepEqual(args.orderBy, [{ id: 'asc' }]);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/activities/:id：命中返回全字段，未命中返回 404', async () => {
  let mode: 'hit' | 'miss' = 'hit';
  __setPrismaForTest(
    fakePrisma({
      activity: {
        findMany: async () => [],
        count: async () => 0,
        findUnique: async () =>
          mode === 'hit'
            ? {
                id: 'act-01',
                title: '彩色纸条沙沙响',
                materials: ['薄纸'],
                steps: [{ stepNumber: 1, title: '准备', description: '剪纸条' }],
                observationTips: ['是否转向声源'],
                reviewStatus: 'approved',
                isVip: false,
              }
            : null,
      },
    }),
  );

  const app = await buildApp();
  try {
    const token = adminToken(app);
    const hit = await app.inject({
      method: 'GET',
      url: '/api/admin/activities/act-01',
      headers: auth(token),
    });
    assert.equal(hit.statusCode, 200);
    const body = hit.json() as { materials: string[]; steps: unknown[] };
    assert.deepEqual(body.materials, ['薄纸']);
    assert.equal(body.steps.length, 1);

    mode = 'miss';
    const miss = await app.inject({
      method: 'GET',
      url: '/api/admin/activities/act-99',
      headers: auth(token),
    });
    assert.equal(miss.statusCode, 404);
    assert.equal((miss.json() as { code: string }).code, 'NOT_FOUND');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/records：日期区间映射为 playedAt gte/lte，按 playedAt 倒序', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      activityRecord: {
        findMany: async (args: unknown) => {
          captured.findMany = args;
          return [
            {
              id: 'r1',
              userId: 'u1',
              activityId: null,
              activityTitle: '历史标题原样',
              durationMinutes: 1,
              totalCount: 1,
              mood: null,
              coverImage: null,
              playedAt: new Date('2026-04-01T00:00:00.000Z'),
            },
          ];
        },
        count: async () => 1,
      },
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/records?userId=u1&dateFrom=2026-04-01T00:00:00.000Z&dateTo=2026-04-30T23:59:59.000Z',
      headers: auth(adminToken(app)),
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { items: Array<Record<string, unknown>> };
    assert.equal(body.items[0]?.activityId, null);
    assert.equal(body.items[0]?.activityTitle, '历史标题原样');
    assert.equal(body.items[0]?.legacyId, undefined);

    const args = captured.findMany as {
      where: { playedAt?: { gte?: Date; lte?: Date } };
      orderBy: unknown;
    };
    assert.equal(args.where.playedAt?.gte?.toISOString(), '2026-04-01T00:00:00.000Z');
    assert.equal(args.where.playedAt?.lte?.toISOString(), '2026-04-30T23:59:59.000Z');
    assert.deepEqual(args.orderBy, [{ playedAt: 'desc' }, { id: 'asc' }]);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('GET /api/admin/feedback：状态与类型筛选、按 createdAt 倒序、处理字段可为 null', async () => {
  const captured: CallLog = {};
  __setPrismaForTest(
    fakePrisma({
      feedback: {
        findMany: async (args: unknown) => {
          captured.findMany = args;
          return [
            {
              id: 'f1',
              userId: null,
              type: 'bug',
              content: '闪退',
              status: 'pending',
              handledByAdminId: null,
              handledAt: null,
              createdAt: new Date('2026-05-01T00:00:00.000Z'),
            },
          ];
        },
        count: async () => 1,
      },
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/feedback?status=pending&type=bug',
      headers: auth(adminToken(app)),
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { items: Array<Record<string, unknown>> };
    assert.equal(body.items[0]?.userId, null);
    assert.equal(body.items[0]?.handledAt, null);
    assert.deepEqual(Object.keys(body.items[0] ?? {}).sort(), [
      'content',
      'createdAt',
      'handledAt',
      'handledByAdminId',
      'id',
      'status',
      'type',
      'userId',
    ]);

    const args = captured.findMany as { where: unknown; orderBy: unknown };
    assert.deepEqual(args.where, { status: 'pending', type: 'bug' });
    assert.deepEqual(args.orderBy, [{ createdAt: 'desc' }, { id: 'asc' }]);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});
