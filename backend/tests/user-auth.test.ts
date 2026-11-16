import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import { __setWechatForTest, type WechatSession } from '../src/lib/wechat.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';
// 明确不配置真实微信参数：配置分支由用例逐个覆盖
delete process.env.WECHAT_APP_ID;
delete process.env.WECHAT_APP_SECRET;

const CONFIGURED = {
  ok: true as const,
  config: { appId: 'wx-test-appid', appSecret: 'test-app-secret-not-real' },
};

function useWechat(exchange: (code: string) => Promise<WechatSession>): void {
  __setWechatForTest({ config: CONFIGURED, exchange: (code) => exchange(code) });
}

function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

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
        return { id: options.existingUserId ?? 'user-created-1', status: options.status ?? 'active' };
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
    __setWechatForTest(null);
  }
}

/* ---------------- 1. 配置缺失 ---------------- */

test('微信配置缺失时登录返回 503 WECHAT_NOT_CONFIGURED，不伪造成功', async () => {
  __setWechatForTest(null);
  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'any-code' },
    });
    assert.equal(response.statusCode, 503);
    const body = response.json() as { code: string; message: string };
    assert.equal(body.code, 'WECHAT_NOT_CONFIGURED');
    assert.equal(JSON.stringify(body).includes('token'), false, '不得返回 token');
  });
});

test('只配置一项时返回配置不完整错误', async () => {
  __setWechatForTest({ config: { ok: false, code: 'WECHAT_CONFIG_INCOMPLETE' } });
  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'any-code' },
    });
    assert.equal(response.statusCode, 503);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'WECHAT_CONFIG_INCOMPLETE');
  });
});

/* ---------------- 2. code 无效 / 上游异常（走真实映射逻辑，stub fetch） ---------------- */

test('微信返回 errcode 40029（code 无效）时登录失败 401', async () => {
  __setWechatForTest({ config: CONFIGURED });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ errcode: 40029, errmsg: 'invalid code' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  try {
    await withApp(async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/public/auth/login',
        payload: { code: 'bad-code' },
      });
      assert.equal(response.statusCode, 401);
      const body = response.json() as { code: string };
      assert.equal(body.code, 'WECHAT_CODE_INVALID');
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('微信网络异常时返回 502，不泄露底层错误与请求参数', async () => {
  __setWechatForTest({ config: CONFIGURED });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('ECONNRESET secret=test-app-secret-not-real');
  }) as typeof fetch;

  try {
    await withApp(async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/public/auth/login',
        payload: { code: 'any-code' },
      });
      assert.equal(response.statusCode, 502);
      const raw = response.body;
      assert.equal(raw.includes('test-app-secret-not-real'), false, '不得泄露 AppSecret');
      const body = response.json() as { code: string };
      assert.equal(body.code, 'WECHAT_UPSTREAM_ERROR');
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('微信未返回 openid 时登录失败，不创建空身份用户', async () => {
  __setWechatForTest({ config: CONFIGURED });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ session_key: 'sk', errcode: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  try {
    await withApp(async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/public/auth/login',
        payload: { code: 'any-code' },
      });
      assert.equal(response.statusCode, 502);
      const body = response.json() as { code: string };
      assert.equal(body.code, 'WECHAT_OPENID_MISSING');
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------------- 3. 登录成功 / 幂等 / 禁用 ---------------- */

test('登录成功：创建用户并签发 typ=user、7 天有效的令牌', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ existingUserId: 'user-1', calls }));
  useWechat(async () => ({ openId: 'openid-abc', unionId: 'union-abc' }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'valid-code' },
    });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { token: string; user: { id: string; status: string } };

    assert.equal(body.user.id, 'user-1');
    assert.equal(body.user.status, 'active');
    assert.equal(typeof body.token, 'string');

    // 令牌载荷与有效期
    const payload = app.jwt.verify<{ sub: string; typ: string; iat: number; exp: number }>(body.token);
    assert.equal(payload.typ, 'user');
    assert.equal(payload.sub, 'user-1');
    assert.equal(payload.exp - payload.iat, 7 * 24 * 3600, '有效期应为 7 天');

    // openId 只作为查询键，不会被前端回传
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.where.openId, 'openid-abc');
    assert.equal(calls[0]?.create.unionId, 'union-abc');

    // 最小响应：不含 openId / unionId / session_key
    const raw = response.body;
    assert.equal(raw.includes('openid-abc'), false);
    assert.equal(raw.includes('union-abc'), false);
    assert.equal(raw.includes('session_key'), false);
  });
});

test('重复登录幂等：同一 openId 两次登录命中同一用户，不重复建号', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ existingUserId: 'user-existing', calls }));
  useWechat(async () => ({ openId: 'openid-same' }));

  await withApp(async (app) => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'code-1' },
    });
    const second = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'code-2' },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    const a = first.json() as { user: { id: string } };
    const b = second.json() as { user: { id: string } };
    assert.equal(a.user.id, b.user.id);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.where.openId, calls[1]?.where.openId, '必须用同一唯一键 upsert');
  });
});

test('已禁用用户登录返回 403，不签发令牌', async () => {
  __setPrismaForTest(fakePrisma({ status: 'disabled' }));
  useWechat(async () => ({ openId: 'openid-disabled' }));

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'valid-code' },
    });
    assert.equal(response.statusCode, 403);
    const body = response.json() as { code: string; token?: string };
    assert.equal(body.code, 'FORBIDDEN');
    assert.equal(body.token, undefined);
  });
});

/* ---------------- 4. unionId 不覆盖 ---------------- */

test('unionId 缺失时 update 为空对象，不覆盖库中已有 unionId', async () => {
  const calls: UpsertCall[] = [];
  __setPrismaForTest(fakePrisma({ calls }));
  useWechat(async () => ({ openId: 'openid-no-union' })); // 无 unionId

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: 'valid-code' },
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(calls[0]?.update, {}, 'update 必须为空对象');
    assert.equal('unionId' in (calls[0]?.create ?? {}), false, 'create 不含 unionId 键');
  });
});

/* ---------------- 5. /auth/me ---------------- */

test('未携带令牌访问 /auth/me 返回 401', async () => {
  await withApp(async (app) => {
    const response = await app.inject({ method: 'GET', url: '/api/public/auth/me' });
    assert.equal(response.statusCode, 401);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'UNAUTHORIZED');
  });
});

test('无效令牌访问 /auth/me 返回 401', async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/public/auth/me',
      headers: auth('not-a-real-jwt'),
    });
    assert.equal(response.statusCode, 401);
  });
});

test('管理员令牌访问用户接口返回 403', async () => {
  await withApp(async (app) => {
    const adminToken = app.jwt.sign({
      sub: 'admin-1',
      username: 'admin',
      role: 'admin',
      typ: 'admin',
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/public/auth/me',
      headers: auth(adminToken),
    });
    assert.equal(response.statusCode, 403);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'FORBIDDEN');
  });
});

test('普通用户令牌访问管理员接口返回 403', async () => {
  await withApp(async (app) => {
    const userToken = app.jwt.sign({ sub: 'user-1', typ: 'user' });
    const response = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: auth(userToken),
    });
    assert.equal(response.statusCode, 403);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'FORBIDDEN');
  });
});

test('有效用户令牌访问 /auth/me 返回最小资料；用户不存在时 401', async () => {
  await withApp(async (app) => {
    const token = app.jwt.sign({ sub: 'user-me', typ: 'user' });

    __setPrismaForTest(fakePrisma({ findUniqueResult: { id: 'user-me', status: 'active' } }));
    const ok = await app.inject({
      method: 'GET',
      url: '/api/public/auth/me',
      headers: auth(token),
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { user: { id: 'user-me', status: 'active' } });

    __setPrismaForTest(fakePrisma({ findUniqueResult: null }));
    const missing = await app.inject({
      method: 'GET',
      url: '/api/public/auth/me',
      headers: auth(token),
    });
    assert.equal(missing.statusCode, 401);
  });
});

/* ---------------- 6. session_key 不进响应 ---------------- */

test('微信返回的 session_key 不出现在登录响应中', async () => {
  const SESSION_KEY = 'SESSION_KEY_DO_NOT_LEAK_9f8e7d';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ openid: 'openid-sk', session_key: SESSION_KEY, errcode: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  __setWechatForTest({ config: CONFIGURED });
  __setPrismaForTest(fakePrisma({ existingUserId: 'user-sk' }));

  try {
    await withApp(async (app) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/public/auth/login',
        payload: { code: 'valid-code' },
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.includes(SESSION_KEY), false, 'session_key 绝不能被返回');
      assert.equal(response.body.includes('session_key'), false);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------------- 7. optionalUser：游客可访问，但无效令牌不得静默放行 ---------------- */

test('optionalUser：无令牌按游客放行；无效令牌 401；管理员令牌 403', async () => {
  const Fastify = (await import('fastify')).default;
  const jwtPlugin = (await import('@fastify/jwt')).default;
  const { registerUserAuth } = await import('../src/plugins/auth.js');
  const { registerErrorHandler } = await import('../src/plugins/error-handler.js');

  const app = Fastify({ logger: false });
  await app.register(jwtPlugin, { secret: 'test-secret-please-change-me-32-chars' });
  registerUserAuth(app);
  registerErrorHandler(app);
  app.get('/probe', { preHandler: [app.optionalUser] }, async (request) => ({
    hasUser: Boolean(request.user),
  }));

  try {
    const guest = await app.inject({ method: 'GET', url: '/probe' });
    assert.equal(guest.statusCode, 200);
    assert.deepEqual(guest.json(), { hasUser: false });

    const invalid = await app.inject({
      method: 'GET',
      url: '/probe',
      headers: auth('broken-token'),
    });
    assert.equal(invalid.statusCode, 401, '带了无效令牌不能当游客放行');

    const adminToken = app.jwt.sign({
      sub: 'admin-1',
      username: 'admin',
      role: 'admin',
      typ: 'admin',
    });
    const admin = await app.inject({ method: 'GET', url: '/probe', headers: auth(adminToken) });
    assert.equal(admin.statusCode, 403);

    const userToken = app.jwt.sign({ sub: 'user-1', typ: 'user' });
    const user = await app.inject({ method: 'GET', url: '/probe', headers: auth(userToken) });
    assert.equal(user.statusCode, 200);
    assert.deepEqual(user.json(), { hasUser: true });
  } finally {
    await app.close();
  }
});

/* ---------------- 8. 参数校验 ---------------- */

test('code 为空时返回 400 校验错误', async () => {
  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/login',
      payload: { code: '' },
    });
    assert.equal(response.statusCode, 400);
  });
});
