/**
 * 人工补偿开关开启场景（动态 import：config/env 在模块导入时解析，
 * 必须在导入后端模块之前设置 ADMIN_COMPENSATION_ENABLED=1）
 *
 * 验证：即使开关开启，人工补偿也只返回 501 未接入，绝不实际发放生产权益
 */
process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';
process.env.ADMIN_COMPENSATION_ENABLED = '1';

const { buildApp } = await import('../src/app.js');
const { __setPrismaForTest } = await import('../src/lib/prisma.js');
const { setMemberOpsFactoryForTest } = await import('../src/lib/member-data.js');

test('人工补偿：开关开启也只返回 501 未接入（不得实际发放生产权益）', async () => {
  const writes: unknown[] = [];
  __setPrismaForTest({
    $executeRaw: (...args: unknown[]) => {
      writes.push(args);
      return 0;
    },
    $queryRaw: async () => [],
  } as never);
  setMemberOpsFactoryForTest(() => ({
    async listMembers() {
      return { rows: [], total: 0 };
    },
    async getMemberDetail() {
      return null;
    },
  }));
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/members/user-1/compensate',
      headers: {
        authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'root', role: 'super_admin', typ: 'admin' })}`,
      },
      payload: { days: 7, reason: '客诉补偿' },
    });
    assert.equal(res.statusCode, 501, res.body);
    assert.equal((res.json() as { code: string }).code, 'COMPENSATION_NOT_IMPLEMENTED');
    assert.equal(writes.length, 0, '不得有任何数据库写入');
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setMemberOpsFactoryForTest(null);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
