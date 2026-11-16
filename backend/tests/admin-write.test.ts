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

const ACTIVITY_PATCH = '/api/admin/activities/act-01';
const FEEDBACK_PATCH = '/api/admin/feedback/fb-1';

function adminToken(app: FastifyInstance): string {
  return app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' });
}

function nonAdminToken(app: FastifyInstance): string {
  const payload = { sub: 'user-1', username: 'user', role: 'admin', typ: 'user' };
  return app.jwt.sign(payload as unknown as AdminJwtPayload);
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

interface ActivityUpdateArgs {
  where: { id: string };
  data: Record<string, unknown>;
}

interface FeedbackUpdateArgs {
  where: { id: string };
  data: Record<string, unknown>;
  select?: Record<string, boolean>;
}

/** 最小 Prisma 替身：只实现写接口需要的 findUnique / update */
function fakePrisma(options: {
  activity?: Record<string, unknown> | null;
  feedback?: Record<string, unknown> | null;
  captured?: Record<string, unknown>;
}): PrismaClient {
  const { activity = null, feedback = null, captured = {} } = options;
  return {
    activity: {
      findUnique: async () => activity,
      update: async (args: ActivityUpdateArgs) => {
        captured.activityUpdate = args;
        return { ...(activity as object), ...args.data };
      },
    },
    feedback: {
      findUnique: async (args: { select?: Record<string, boolean> }) => {
        captured.feedbackFind = args;
        return feedback;
      },
      update: async (args: FeedbackUpdateArgs) => {
        captured.feedbackUpdate = args;
        return { ...(feedback as object), ...args.data };
      },
    },
  } as unknown as PrismaClient;
}

const fullActivity = {
  id: 'act-01',
  title: '彩色纸条沙沙响',
  subtitle: null,
  ageRange: '6-8个月',
  category: '感官认知',
  duration: '5-8分钟',
  materials: ['薄纸'],
  steps: [{ stepNumber: 1, title: '准备', description: '剪纸条' }],
  observationTips: ['是否转向声源'],
  isReviewed: true,
  reviewStatus: 'approved',
  auditReason: null,
  accentColor: 'sage',
  isVip: false,
};

const fullFeedback = {
  id: 'fb-1',
  userId: 'u1',
  type: 'bug',
  content: '闪退',
  status: 'pending',
  handledByAdminId: null,
  handledAt: null,
  createdAt: new Date('2026-05-01T00:00:00.000Z'),
};

// ---------- 认证与权限 ----------

test('两个写接口未携带令牌一律 401', async () => {
  const app = await buildApp();
  try {
    for (const [url, payload] of [
      [ACTIVITY_PATCH, { title: '新标题' }],
      [FEEDBACK_PATCH, { status: 'processing' }],
    ] as const) {
      const response = await app.inject({ method: 'PATCH', url, payload });
      assert.equal(response.statusCode, 401, `${url} 应返回 401，实际 ${response.statusCode}`);
      assert.equal((response.json() as { code: string }).code, 'UNAUTHORIZED');
    }
  } finally {
    await app.close();
  }
});

test('非管理员令牌（typ!=admin）访问写接口返回 403', async () => {
  const app = await buildApp();
  try {
    const token = nonAdminToken(app);
    for (const [url, payload] of [
      [ACTIVITY_PATCH, { title: '新标题' }],
      [FEEDBACK_PATCH, { status: 'processing' }],
    ] as const) {
      const response = await app.inject({ method: 'PATCH', url, payload, headers: auth(token) });
      assert.equal(response.statusCode, 403, `${url} 应返回 403，实际 ${response.statusCode}`);
      assert.equal((response.json() as { code: string }).code, 'FORBIDDEN');
    }
  } finally {
    await app.close();
  }
});

test('数据库未配置时写接口返回 503', async () => {
  __setPrismaForTest(null);
  const app = await buildApp();
  try {
    const token = adminToken(app);
    const response = await app.inject({
      method: 'PATCH',
      url: ACTIVITY_PATCH,
      payload: { title: '新标题' },
      headers: auth(token),
    });
    assert.equal(response.statusCode, 503);
    assert.equal((response.json() as { code: string }).code, 'DATABASE_UNAVAILABLE');
  } finally {
    await app.close();
  }
});

// ---------- 活动编辑 ----------

test('PATCH 活动：合法五字段更新成功，data 仅包含白名单字段', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ activity: fullActivity, captured }));

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: ACTIVITY_PATCH,
      headers: auth(adminToken(app)),
      payload: {
        title: '  彩色纸条真好吃  ',
        subtitle: '  新增副标题 ',
        ageRange: '6-9个月',
        category: '感官',
        duration: '6-10分钟',
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as Record<string, unknown>;
    assert.equal(body.title, '彩色纸条真好吃');
    assert.equal(body.reviewStatus, 'approved');
    assert.equal(body.isReviewed, true);
    assert.deepEqual(body.materials, ['薄纸']);

    const args = captured.activityUpdate as ActivityUpdateArgs;
    assert.deepEqual(Object.keys(args.data).sort(), [
      'ageRange',
      'category',
      'duration',
      'subtitle',
      'title',
    ]);
    assert.equal(args.where.id, 'act-01');
    // 去空格已生效
    assert.equal(args.data.title, '彩色纸条真好吃');
    assert.equal(args.data.subtitle, '新增副标题');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 活动：审核字段与内容字段一律拒绝，且不触发更新', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ activity: fullActivity, captured }));

  const app = await buildApp();
  try {
    const token = adminToken(app);
    const cases: Array<Record<string, unknown>> = [
      { isReviewed: true },
      { reviewStatus: 'pending_safety_audit' },
      { auditReason: '人工改成通过' },
      { isVip: true },
      { materials: ['新料'] },
      { steps: [{ stepNumber: 1, title: 'x', description: 'y' }] },
      { observationTips: null },
      { coverImage: '/x.png' },
      { accentColor: 'blue' },
      { id: 'act-02' },
      // 合法字段混入非法字段同样整体拒绝
      { title: '合法标题', isReviewed: true },
    ];
    for (const payload of cases) {
      const response = await app.inject({
        method: 'PATCH',
        url: ACTIVITY_PATCH,
        headers: auth(token),
        payload,
      });
      assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} 应返回 400`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
    assert.equal(captured.activityUpdate, undefined, '非法请求不得执行 update');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 活动：空请求体、类型错误、超长与空白字段均 400', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ activity: fullActivity, captured }));

  const app = await buildApp();
  try {
    const token = adminToken(app);
    const cases: Array<Record<string, unknown>> = [
      {},
      { title: 123 },
      { duration: 8 },
      { title: '   ' },
      { title: 'x'.repeat(121) },
      { subtitle: 'x'.repeat(256) },
      { ageRange: 'x'.repeat(33) },
      { category: 'x'.repeat(33) },
    ];
    for (const payload of cases) {
      const response = await app.inject({
        method: 'PATCH',
        url: ACTIVITY_PATCH,
        headers: auth(token),
        payload,
      });
      assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} 应返回 400`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
    assert.equal(captured.activityUpdate, undefined);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 活动：不存在返回 404', async () => {
  __setPrismaForTest(fakePrisma({ activity: null }));
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: ACTIVITY_PATCH,
      headers: auth(adminToken(app)),
      payload: { title: '新标题' },
    });
    assert.equal(response.statusCode, 404);
    assert.equal((response.json() as { code: string }).code, 'NOT_FOUND');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

// ---------- 反馈处理 ----------

test('PATCH 反馈：状态更新成功，处理人取自当前管理员令牌', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ feedback: fullFeedback, captured }));

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: FEEDBACK_PATCH,
      headers: auth(adminToken(app)),
      payload: { status: 'resolved' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as Record<string, unknown>;
    assert.equal(body.status, 'resolved');
    assert.equal(body.handledByAdminId, 'admin-1');

    const args = captured.feedbackUpdate as FeedbackUpdateArgs;
    assert.deepEqual(Object.keys(args.data).sort(), ['handledAt', 'handledByAdminId', 'status']);
    assert.equal(args.data.handledByAdminId, 'admin-1');
    assert.ok(args.data.handledAt instanceof Date);
    // 返回字段与列表接口保持一致
    assert.deepEqual(Object.keys(args.select ?? {}).sort(), [
      'content',
      'createdAt',
      'handledAt',
      'handledByAdminId',
      'id',
      'status',
      'type',
      'userId',
    ]);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 反馈：客户端传入处理人或处理时间一律拒绝', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ feedback: fullFeedback, captured }));

  const app = await buildApp();
  try {
    const token = adminToken(app);
    const cases: Array<Record<string, unknown>> = [
      { handledByAdminId: 'admin-2' },
      { status: 'processing', handledAt: new Date().toISOString() },
      { status: 'processing', handledByAdminId: 'admin-2' },
      { content: '改内容' },
      { type: 'suggestion' },
      { userId: 'u2' },
      {},
    ];
    for (const payload of cases) {
      const response = await app.inject({
        method: 'PATCH',
        url: FEEDBACK_PATCH,
        headers: auth(token),
        payload,
      });
      assert.equal(response.statusCode, 400, `${JSON.stringify(payload)} 应返回 400`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
    assert.equal(captured.feedbackUpdate, undefined);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 反馈：非法状态值与不存在的反馈', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(fakePrisma({ feedback: fullFeedback, captured }));

  const app = await buildApp();
  try {
    const token = adminToken(app);
    for (const status of ['done', 'PENDING', '', null]) {
      const response = await app.inject({
        method: 'PATCH',
        url: FEEDBACK_PATCH,
        headers: auth(token),
        payload: { status },
      });
      assert.equal(response.statusCode, 400, `status=${String(status)} 应返回 400`);
      assert.equal((response.json() as { code: string }).code, 'VALIDATION_ERROR');
    }
    assert.equal(captured.feedbackUpdate, undefined);
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 反馈：反馈不存在返回 404', async () => {
  __setPrismaForTest(fakePrisma({ feedback: null }));
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: FEEDBACK_PATCH,
      headers: auth(adminToken(app)),
      payload: { status: 'closed' },
    });
    assert.equal(response.statusCode, 404);
    assert.equal((response.json() as { code: string }).code, 'NOT_FOUND');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});

test('PATCH 反馈：状态未变化时不写库，handledAt 保持原值', async () => {
  const captured: Record<string, unknown> = {};
  __setPrismaForTest(
    fakePrisma({
      feedback: { ...fullFeedback, status: 'processing', handledByAdminId: 'admin-9', handledAt: new Date('2026-05-02T00:00:00.000Z') },
      captured,
    }),
  );

  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'PATCH',
      url: FEEDBACK_PATCH,
      headers: auth(adminToken(app)),
      payload: { status: 'processing' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const body = response.json() as Record<string, unknown>;
    assert.equal(body.handledByAdminId, 'admin-9');
    assert.equal(captured.feedbackUpdate, undefined, '状态未变化不得执行 update');
  } finally {
    __setPrismaForTest(null);
    await app.close();
  }
});
