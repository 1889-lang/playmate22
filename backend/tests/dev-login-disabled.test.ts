/**
 * dev-login 生产禁用用例：NODE_ENV=production 时路由代码路径不存在。
 *
 * 注意：node --test 每个文件独立进程；必须先设置环境变量、再动态 import。
 * 本文件任何用例都不应触达数据库（fake prisma 兜底）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

process.env.NODE_ENV = 'production';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = 'prod-simulation-secret-32-chars-minimum-padding';
// 即使开关全开，生产环境也必须不注册路由
process.env.DEV_LOGIN_ENABLED = 'true';
process.env.DEV_LOGIN_TOKEN = 'should-never-register-in-production';

const { buildApp } = await import('../src/app.js');
const { __setPrismaForTest } = await import('../src/lib/prisma.js');
const { shouldRegisterDevLogin } = await import('../src/routes/public/auth.js');

/** 空替身：任何未预期的 upsert 都会让计数暴露问题 */
function fakePrisma(): PrismaClient {
  return {
    user: {
      upsert: async () => {
        throw new Error('生产形态下不允许创建用户');
      },
      findUnique: async () => null,
    },
  } as unknown as PrismaClient;
}

async function withProdApp(fn: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
  }
}

test('shouldRegisterDevLogin 在 production 下恒为 false（即使开关与密钥齐备）', async () => {
  assert.equal(shouldRegisterDevLogin({ NODE_ENV: 'production', DEV_LOGIN_ENABLED: true, DEV_LOGIN_TOKEN: 'x' }), false);
});

test('production 下 POST /api/public/auth/dev-login 路由不存在（404），不建号', async () => {
  __setPrismaForTest(fakePrisma());

  await withProdApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/auth/dev-login',
      headers: { 'x-dev-login-token': 'should-never-register-in-production' },
      payload: { openIdTag: 'tester1' },
    });
    assert.equal(response.statusCode, 404, '生产环境该路由必须根本不存在');
    assert.equal(response.body.includes('token'), false);
  });
});
