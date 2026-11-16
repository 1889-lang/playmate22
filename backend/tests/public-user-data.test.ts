import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

interface BabyUpsertArgs {
  where: { userId: string };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}

interface RecordCreateArgs {
  data: Record<string, unknown>;
}

interface RecordFindManyArgs {
  where: Record<string, unknown>;
  skip?: number;
  take?: number;
}

function fakePrisma(options?: {
  baby?: Record<string, unknown> | null;
  babyUpsertCalls?: BabyUpsertArgs[];
  records?: Array<Record<string, unknown>>;
  recordFindManyCalls?: RecordFindManyArgs[];
  existingLegacy?: Record<string, unknown> | null;
  recordCreateCalls?: RecordCreateArgs[];
  activityExists?: boolean;
  feedbackCalls?: Array<Record<string, unknown>>;
}): PrismaClient {
  const opts = options ?? {};
  return {
    baby: {
      findUnique: async () => (opts.baby === undefined ? null : opts.baby),
      upsert: async (args: BabyUpsertArgs) => {
        (opts.babyUpsertCalls ?? []).push(args);
        return {
          id: 'baby-1',
          nickname: (args.create.nickname ?? args.update.nickname ?? null) as string | null,
          birthday: (args.create.birthday ?? args.update.birthday ?? null) as Date | null,
          createdAt: new Date('2026-11-01T00:00:00.000Z'),
          updatedAt: new Date('2026-11-12T00:00:00.000Z'),
        };
      },
    },
    activityRecord: {
      findMany: async (args: RecordFindManyArgs) => {
        (opts.recordFindManyCalls ?? []).push(args);
        return opts.records ?? [];
      },
      count: async () => (opts.records ?? []).length,
      findUnique: async () => opts.existingLegacy ?? null,
      create: async (args: RecordCreateArgs) => {
        (opts.recordCreateCalls ?? []).push(args);
        return {
          id: 'rec-1',
          activityId: (args.data.activityId ?? null) as string | null,
          activityTitle: args.data.activityTitle as string,
          durationMinutes: (args.data.durationMinutes ?? null) as number | null,
          totalCount: (args.data.totalCount ?? null) as number | null,
          mood: (args.data.mood ?? null) as string | null,
          coverImage: (args.data.coverImage ?? null) as string | null,
          playedAt: args.data.playedAt as Date,
          legacyId: (args.data.legacyId ?? null) as string | null,
          createdAt: new Date('2026-11-12T00:00:00.000Z'),
        };
      },
    },
    activity: {
      findUnique: async () => (opts.activityExists ? { id: 'act-01' } : null),
    },
    feedback: {
      create: async (args: Record<string, unknown>) => {
        (opts.feedbackCalls ?? []).push(args);
        const data = (args as { data: Record<string, unknown> }).data;
        return {
          id: 'fb-1',
          type: data.type,
          status: 'pending',
          createdAt: new Date('2026-11-12T00:00:00.000Z'),
        };
      },
    },
  } as unknown as PrismaClient;
}

async function withApp(fn: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
  }
}

/* ---------------- 宝宝档案 ---------------- */

test('宝宝档案：未登录 401，管理员令牌 403', async () => {
  await withApp(async (app) => {
    const guest = await app.inject({ method: 'GET', url: '/api/public/baby' });
    assert.equal(guest.statusCode, 401);

    const adminToken = app.jwt.sign({
      sub: 'admin-1',
      username: 'admin',
      role: 'admin',
      typ: 'admin',
    });
    const admin = await app.inject({
      method: 'GET',
      url: '/api/public/baby',
      headers: auth(adminToken),
    });
    assert.equal(admin.statusCode, 403);
  });
});

test('宝宝档案：无档案返回 { baby: null }，不伪造默认档案', async () => {
  __setPrismaForTest(fakePrisma({ baby: null }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-1', typ: 'user' });
    const response = await app.inject({
      method: 'GET',
      url: '/api/public/baby',
      headers: auth(token),
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { baby: null });
  });
});

test('宝宝档案：PUT 按 JWT 用户 upsert，客户端传入的 userId 被剥离', async () => {
  const calls: BabyUpsertArgs[] = [];
  __setPrismaForTest(fakePrisma({ babyUpsertCalls: calls }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-42', typ: 'user' });
    const ok = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { nickname: ' 小芽芽 ' },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.where.userId, 'user-42');
    assert.equal(calls[0]?.create.nickname, '小芽芽');

    // 客户端尝试注入 userId：Fastify 默认剥离额外字段，身份仍只来自 JWT
    const inject = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { nickname: 'x', userId: 'user-hacked' },
    });
    assert.equal(inject.statusCode, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.where.userId, 'user-42', '注入的 userId 必须被忽略');
    assert.equal(calls[1]?.create.userId, 'user-42', 'create 的 userId 只能来自 JWT');
    assert.equal('userId' in (calls[1]?.update ?? {}), false);
  });
});

test('宝宝档案：空昵称写 null；月份字段不被接收', async () => {
  const calls: BabyUpsertArgs[] = [];
  __setPrismaForTest(fakePrisma({ babyUpsertCalls: calls }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-1', typ: 'user' });

    const cleared = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { nickname: '   ' },
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(calls[0]?.update.nickname, null);

    // currentMonths 不在模型中，禁止落库
    const months = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { currentMonths: 7 },
    });
    assert.equal(months.statusCode, 400);
  });
});

test('宝宝档案：生日格式与未来日期校验', async () => {
  const calls: BabyUpsertArgs[] = [];
  __setPrismaForTest(fakePrisma({ babyUpsertCalls: calls }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-1', typ: 'user' });

    const bad = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { birthday: '2026/01/01' },
    });
    assert.equal(bad.statusCode, 400);

    const invalidDate = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { birthday: '2026-02-30' },
    });
    assert.equal(invalidDate.statusCode, 400);

    const future = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { birthday: '2099-01-01' },
    });
    assert.equal(future.statusCode, 400);

    const ok = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: { birthday: '2026-04-06' },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.update.birthday instanceof Date, true);
  });
});

test('宝宝档案：空请求体 400（至少一个字段）', async () => {
  __setPrismaForTest(fakePrisma());
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-1', typ: 'user' });
    const response = await app.inject({
      method: 'PUT',
      url: '/api/public/baby',
      headers: auth(token),
      payload: {},
    });
    assert.equal(response.statusCode, 400);
  });
});

/* ---------------- 成长足迹 ---------------- */

test('成长记录：列表强制按 JWT 用户过滤，分页参数生效', async () => {
  const calls: RecordFindManyArgs[] = [];
  __setPrismaForTest(
    fakePrisma({
      recordFindManyCalls: calls,
      records: [
        {
          id: 'r1',
          activityId: 'act-01',
          activityTitle: '彩色纸条沙沙响',
          durationMinutes: 8,
          totalCount: 1,
          mood: '开心',
          coverImage: null,
          playedAt: new Date('2026-11-11T02:00:00.000Z'),
          legacyId: 'footprint_1',
          createdAt: new Date('2026-11-11T02:00:00.000Z'),
        },
      ],
    }),
  );
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-9', typ: 'user' });
    const response = await app.inject({
      method: 'GET',
      url: '/api/public/records?page=2&pageSize=5',
      headers: auth(token),
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { items: unknown[]; total: number; page: number; pageSize: number };
    assert.equal(body.total, 1);
    assert.equal(body.page, 2);
    assert.equal(body.pageSize, 5);
    assert.equal(calls[0]?.where.userId, 'user-9');
    assert.equal((calls[0] as RecordFindManyArgs).skip, 5);
    assert.equal((calls[0] as RecordFindManyArgs).take, 5);
    // 响应不含 userId
    assert.equal(JSON.stringify(body).includes('userId'), false);
  });
});

test('成长记录：未登录 401', async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: 'GET', url: '/api/public/records' });
    assert.equal(response.statusCode, 401);
  });
});

test('成长记录：创建成功写入 userId 与 legacyId；activityId 不存在时写 null', async () => {
  const calls: RecordCreateArgs[] = [];
  __setPrismaForTest(fakePrisma({ recordCreateCalls: calls, activityExists: false }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-7', typ: 'user' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: {
        activityId: 'act-99',
        activityTitle: '寻找躲猫猫',
        durationMinutes: 5,
        totalCount: 1,
        mood: '好奇',
        legacyId: 'footprint_1762900000000',
      },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { record: { legacyId: string }; duplicated: boolean };
    assert.equal(body.duplicated, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.data.userId, 'user-7');
    assert.equal(calls[0]?.data.activityId, null, '不存在的活动不伪造关联');
    assert.equal(calls[0]?.data.activityTitle, '寻找躲猫猫');
  });
});

test('成长记录：同一 legacyId 重复提交幂等，不产生第二条记录', async () => {
  const calls: RecordCreateArgs[] = [];
  __setPrismaForTest(
    fakePrisma({
      recordCreateCalls: calls,
      existingLegacy: {
        id: 'r1',
        userId: 'user-7',
        activityId: null,
        activityTitle: '寻找躲猫猫',
        durationMinutes: 5,
        totalCount: 1,
        mood: null,
        coverImage: null,
        playedAt: new Date('2026-11-12T01:00:00.000Z'),
        legacyId: 'footprint_same',
        createdAt: new Date('2026-11-12T01:00:00.000Z'),
      },
    }),
  );
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-7', typ: 'user' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: { activityTitle: '寻找躲猫猫', legacyId: 'footprint_same' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { duplicated: boolean };
    assert.equal(body.duplicated, true);
    assert.equal(calls.length, 0, '幂等命中不得再次写库');
  });
});

test('成长记录：legacyId 撞到他人记录时 409，不覆盖', async () => {
  const calls: RecordCreateArgs[] = [];
  __setPrismaForTest(
    fakePrisma({
      recordCreateCalls: calls,
      existingLegacy: { id: 'r-x', userId: 'other-user', legacyId: 'footprint_clash' },
    }),
  );
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-7', typ: 'user' });
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: { activityTitle: 'x', legacyId: 'footprint_clash' },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(calls.length, 0);
  });
});

test('成长记录：非法 legacyId / 未来 playedAt / 空标题被拒绝', async () => {
  const calls: RecordCreateArgs[] = [];
  __setPrismaForTest(fakePrisma({ recordCreateCalls: calls }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-7', typ: 'user' });

    const badLegacy = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: { activityTitle: 'x', legacyId: '../../etc/passwd' },
    });
    assert.equal(badLegacy.statusCode, 400);

    const future = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: { activityTitle: 'x', playedAt: '2099-01-01T00:00:00.000Z' },
    });
    assert.equal(future.statusCode, 400);

    const blank = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(token),
      payload: { activityTitle: '   ' },
    });
    assert.equal(blank.statusCode, 400);

    assert.equal(calls.length, 0, '非法请求均不得写库');
  });
});

/* ---------------- 用户反馈 ---------------- */

test('用户反馈：游客可提交且 userId 为空', async () => {
  const calls: Array<Record<string, unknown>> = [];
  __setPrismaForTest(fakePrisma({ feedbackCalls: calls }));
  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/feedback',
      payload: { type: 'suggestion', content: '希望增加 12-18 月龄的活动' },
    });
    assert.equal(response.statusCode, 200);
    const data = (calls[0] as { data: Record<string, unknown> }).data;
    assert.equal(data.userId, null);
    assert.equal(data.type, 'suggestion');
    assert.equal(data.status, undefined, '不允许客户端指定 status');

    const body = response.json() as { feedback: { status: string; id: string } };
    assert.equal(body.feedback.status, 'pending');
  });
});

test('用户反馈：登录用户自动关联 userId，客户端指定的 status 被剥离', async () => {
  const calls: Array<Record<string, unknown>> = [];
  __setPrismaForTest(fakePrisma({ feedbackCalls: calls }));
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-3', typ: 'user' });
    const ok = await app.inject({
      method: 'POST',
      url: '/api/public/feedback',
      headers: auth(token),
      payload: { content: '打卡记录有时不显示' },
    });
    assert.equal(ok.statusCode, 200);
    const data = (calls[0] as { data: Record<string, unknown> }).data;
    assert.equal(data.userId, 'user-3');
    assert.equal(data.type, 'other', '未传 type 时默认 other');

    const attempt = await app.inject({
      method: 'POST',
      url: '/api/public/feedback',
      headers: auth(token),
      payload: { content: 'x', status: 'resolved', handledByAdminId: 'admin-1' },
    });
    assert.equal(attempt.statusCode, 200);
    const second = (calls[1] as { data: Record<string, unknown> }).data;
    assert.equal(second.status, undefined, 'status 只能由服务端写入 pending');
    assert.equal(second.handledByAdminId, undefined);
  });
});

test('用户反馈：空白内容与超长内容被拒绝', async () => {
  const calls: Array<Record<string, unknown>> = [];
  __setPrismaForTest(fakePrisma({ feedbackCalls: calls }));
  await withApp(async (app) => {
    const blank = await app.inject({
      method: 'POST',
      url: '/api/public/feedback',
      payload: { content: '    ' },
    });
    assert.equal(blank.statusCode, 400);

    const tooLong = await app.inject({
      method: 'POST',
      url: '/api/public/feedback',
      payload: { content: 'a'.repeat(1001) },
    });
    assert.equal(tooLong.statusCode, 400);

    assert.equal(calls.length, 0);
  });
});
