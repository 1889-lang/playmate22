import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

test('GET /api/health 返回 200 并如实报告数据库状态', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(response.statusCode, 200);

    const body = response.json() as {
      status: string;
      service: string;
      database: string;
      timestamp: string;
    };

    assert.equal(body.status, 'ok');
    assert.equal(body.service, 'playmate22-backend');
    assert.ok(
      ['up', 'down', 'not_configured'].includes(body.database),
      `database 取值异常: ${body.database}`,
    );
    assert.ok(!Number.isNaN(Date.parse(body.timestamp)));
  } finally {
    await app.close();
  }
});

test('未知路由返回统一的 404 结构', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({ method: 'GET', url: '/api/not-exists' });
    assert.equal(response.statusCode, 404);
    const body = response.json() as { code: string; message: string; requestId: string };
    assert.equal(body.code, 'ROUTE_NOT_FOUND');
    assert.ok(body.message.includes('/api/not-exists'));
    assert.ok(typeof body.requestId === 'string' && body.requestId.length > 0);
  } finally {
    await app.close();
  }
});

test('管理员登录参数校验：缺失字段返回 400 VALIDATION_ERROR', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/admin/auth/login',
      payload: { username: 'admin' },
    });
    assert.equal(response.statusCode, 400);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'VALIDATION_ERROR');
  } finally {
    await app.close();
  }
});

test('未携带令牌访问 /api/admin/auth/me 返回 401', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({ method: 'GET', url: '/api/admin/auth/me' });
    assert.equal(response.statusCode, 401);
    const body = response.json() as { code: string };
    assert.equal(body.code, 'UNAUTHORIZED');
  } finally {
    await app.close();
  }
});
