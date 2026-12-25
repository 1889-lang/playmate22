/**
 * dev-login（dev 环境专用测试登录）用例：路由已注册的形态。
 *
 * 注意：node --test 每个文件独立进程；env.ts 在模块加载时解析 process.env，
 * 因此必须先设置环境变量、再用动态 import 加载应用代码。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';
process.env.DEV_LOGIN_ENABLED = 'true';
process.env.DEV_LOGIN_TOKEN = 'dev-login-test-token-local-only-not-a-secret-for-prod';

const { buildApp } = await import('../src/app.js');
const { __setPrismaForTest } = await import('../src/lib/prisma.js');
const { shouldRegisterDevLogin } = await import('../src/routes/public/auth.js');

const DEV_TOKEN = process.env.DEV_LOGIN_TOKEN;

interface UpsertCall {
  where: { openId?: string };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}

interface UserRow {
  id: string;
  status: 'active' | 'disabled';
}

/** 最小 Prisma 替身：只实现本功能用到的 user.upsert / user.findUnique */
function fakePrisma(options: {
  existingUserId?: string;
  status?: 'active' | 'disabled';
  calls?: UpsertCall[];
  findUniqueResult?: UserRow | null;
}): PrismaClient {
  const calls = options.calls ?? [];
  return {
    user: {
      upsert: async (args: UpsertCall) => {
        calls.push(args);
        return { id: options.existingUserId ?? 'dev-user-1', status: options.status ?? 'active' };
      },
      findUnique: async () => options.findUniqueResult ?? null,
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

/* ---------------- 1. 注册条件 ---------------- */

test('shouldRegisterDevLogin：非 production + 开关开启 + 密钥非空才注册', async () => {
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'test', DEV_LOGIN_ENABLED: true, DEV_LOGIN_TOKEN: 'x' }), true);
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'development', DEV_LOGIN_ENABLED: true, DEV_LOGIN_TOKEN: 'x' }), true);
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'production', DEV_LOGIN_ENABLED: true, DEV_LOGIN_TOKEN: 'x' }), false);
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'test', DEV_LOGIN_ENABLED: false, DEV_LOGIN_TOKEN: 'x' }), false);
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'test', DEV_LOGIN_ENABLED: true, DEV_LOGIN_TOKEN: '' }), false);
});

/* ---------------- 2. 正确密钥登录 ---------------- */

test('正确密钥 dev-login：upsert 固定前缀 openId，签发 typ=user 的 7 天令牌', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ existingUserId: 'dev-user-1', calls }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': DEV_TOKEN },
      payload: { openIdTag: 'tester1' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { token: string; user: { id: string; status: string } };
    assert.equal(body.user.id, 'dev-user-1');
    assert.equal(body.user.status, 'active');
    assert.equal(typeof body.token, 'string');

    const payload = app.jwt.verify<{ sub: string; typ: string; iat: number; exp: number }>(body.token);
    assert.equal(payload.typ, 'user', '必须签发 typ=user 的用户令牌');
    assert.equal(payload.sub, 'dev-user-1');
    assert.equal(payload.exp - payload.iat, 7 * 24 * 3600, '有效期应与正式登录一致（7 天）');

    // upsert 键必须是固定前缀 + 受限标签
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.where.openId, 'devtest_tester1');
    assert.deepEqual(calls[0]?.create, { openId: 'devtest_tester1' });
    assert.deepEqual(calls[0]?.update, {});

    // 响应最小化：不回传 openId / 标签
    assert.equal(response.body.includes('devtest_'), false);
    assert.equal(response.body.includes('tester1'), false);
  });
});

/* ---------------- 3. 密钥错误 / 缺失：拒绝且不建号 ---------------- */

test('错误密钥返回 401，不建号不签发令牌', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ calls }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': 'wrong-token' },
      payload: { openIdTag: 'tester1' },
    });
    assert.equal(response.statusCode, 401);
    const body = response.json() as { code: string; token?: string };
    assert.equal(body.code, 'DEV_LOGIN_UNAUTHORIZED');
    assert.equal(body.token, undefined);
    assert.equal(calls.length, 0, '密钥错误时绝不能 upsert 用户');
  });
});

test('缺失密钥请求被拒绝（400 校验），不建号不签发令牌', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ calls }));
  const JWT_LIKE = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      payload: { openIdTag: 'tester1' },
    });
    assert.ok(response.statusCode === 400 || response.statusCode === 401, `实际 ${response.statusCode}`);
    assert.equal(calls.length, 0, '密钥缺失时绝不能 upsert 用户');
    assert.equal(JWT_LIKE.test(response.body), false, '响应不得包含任何 JWT 令牌');
  });
});

test('大小写不同的密钥同样被拒绝（恒定时间比较不产生旁路）', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ calls }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': DEV_TOKEN.toUpperCase() },
      payload: { openIdTag: 'tester1' },
    });
    assert.equal(response.statusCode, 401);
    assert.equal(calls.length, 0);
  });
});

/* ---------------- 4. openIdTag 输入校验 ---------------- */

test('openIdTag 不符合白名单时返回 400，不建号', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ calls }));
  const badTags = ['Tester1', 'tag with space', 'a'.repeat(33), ''];

  await withApp(async (app) => {
    for (const tag of badTags) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/public/auth/dev-login',
        headers: { 'x-dev-login-token': DEV_TOKEN },
        payload: { openIdTag: tag },
      });
      assert.equal(response.statusCode, 400, `tag=${JSON.stringify(tag)} 应为 400`);
    }
    assert.equal(calls.length, 0, '非法标签绝不能建号');
  });
});

/* ---------------- 5. 与现有鉴权体系协同 ---------------- */

test('dev-login 取得的用户令牌可通过现有 authenticateUser 访问 /auth/me', async () => {
  __setPrismaForTest(fakePrisma({ existingUserId: 'dev-user-2' }));

  await withApp(async (app) => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': DEV_TOKEN },
      payload: { openIdTag: 'tester2' },
    });
    assert.equal(login.statusCode, 200);
    const { token } = login.json() as { token: string };

    __setPrismaForTest(fakePrisma({ findUniqueResult: { id: 'dev-user-2', status: 'active' } }));
    const me = await app.inject({
      method: 'GET',
      url: '/api/public/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json(), { user: { id: 'dev-user-2', status: 'active' } });
  });
});

test('已禁用的 dev 测试用户登录返回 403，不签发令牌', async () => {
  __setPrismaForTest(fakePrisma({ status: 'disabled' }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': DEV_TOKEN },
      payload: { openIdTag: 'disabled1' },
    });
    assert.equal(response.statusCode, 403);
    const body = response.json() as { token?: string };
    assert.equal(body.token, undefined);
  });
});
