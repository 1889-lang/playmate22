/**
 * 订单异常识别测试（本地隔离，不连真实数据库）
 *
 * 覆盖：computeAbnormalFlags 各类异常口径 / abnormal=1 筛选参数透传 SQL 层 / 认证
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import { setPaymentOpsFactoryForTest, type PaymentOps } from '../src/lib/payment-data.js';
import {
  computeAbnormalFlags,
  ORDER_ABNORMAL_LABELS,
} from '../src/routes/admin/orders.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const NOW = new Date('2026-11-16T08:00:00Z');
const HOUR_MS = 60 * 60 * 1000;

function makeRow(partial: Partial<Parameters<typeof computeAbnormalFlags>[0]>): Parameters<typeof computeAbnormalFlags>[0] {
  return {
    status: 'paid',
    grantState: 'success',
    paidAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    createdAt: new Date(NOW.getTime() - 15 * 60 * 1000),
    paidFee: 100,
    amount: '1.00',
    ...partial,
  };
}

/* ---------------- 单元：异常标记 ---------------- */

test('正常订单无异常标记', () => {
  assert.deepEqual(computeAbnormalFlags(makeRow({}), NOW), []);
});

test('发放失败：paid + grantState=failed → grant_failed', () => {
  assert.deepEqual(computeAbnormalFlags(makeRow({ grantState: 'failed' }), NOW), ['grant_failed']);
});

test('支付后超过1小时未发放 → grant_delayed；1小时内不标', () => {
  assert.deepEqual(
    computeAbnormalFlags(makeRow({ grantState: 'pending', paidAt: new Date(NOW.getTime() - 2 * HOUR_MS) }), NOW),
    ['grant_delayed'],
  );
  assert.deepEqual(
    computeAbnormalFlags(makeRow({ grantState: 'pending', paidAt: new Date(NOW.getTime() - 30 * 60 * 1000) }), NOW),
    [],
  );
});

test('下单超过24小时未支付 → unpaid_overdue', () => {
  assert.deepEqual(
    computeAbnormalFlags(makeRow({ status: 'created', grantState: 'none', paidAt: null, createdAt: new Date(NOW.getTime() - 25 * HOUR_MS) }), NOW),
    ['unpaid_overdue'],
  );
});

test('实付金额与订单金额不一致 → fee_mismatch', () => {
  assert.deepEqual(computeAbnormalFlags(makeRow({ paidFee: 200, amount: '1.00' }), NOW), ['fee_mismatch']);
  // 未支付（paidFee 为空）不算不一致
  assert.deepEqual(computeAbnormalFlags(makeRow({ paidFee: null }), NOW), []);
});

test('已退款但权益未回收 → refunded_with_grant', () => {
  assert.deepEqual(
    computeAbnormalFlags(makeRow({ status: 'refunded', grantState: 'success' }), NOW),
    ['refunded_with_grant'],
  );
});

test('异常标记均有中文文案映射', () => {
  for (const flag of ['grant_failed', 'grant_delayed', 'unpaid_overdue', 'fee_mismatch', 'refunded_with_grant'] as const) {
    assert.ok(ORDER_ABNORMAL_LABELS[flag].length > 0);
  }
});

/* ---------------- 路由：abnormal=1 筛选 ---------------- */

interface Capture {
  filter?: Record<string, unknown>;
}

function makeMemoryPaymentOps(capture: Capture): PaymentOps {
  const noop = async (): Promise<void> => undefined;
  return {
    purchase: {
      create: noop,
      findByOrderNo: async () => null,
      listByUser: async () => [],
      markPaid: async () => false,
      closeUnpaid: async () => false,
      claimGrant: async () => false,
      markGrant: noop,
      listGrantDue: async () => [],
      async listForAdmin(filter) {
        capture.filter = { ...filter };
        return { rows: [], total: 0 };
      },
    },
    user: {
      findOpenId: async () => null,
    },
  };
}

async function withCapture(fn: (app: FastifyInstance, capture: Capture) => Promise<void>): Promise<void> {
  const capture: Capture = {};
  __setPrismaForTest({} as unknown as PrismaClient);
  setPaymentOpsFactoryForTest(() => makeMemoryPaymentOps(capture));
  const app = await buildApp();
  try {
    await fn(app, capture);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setPaymentOpsFactoryForTest(null);
  }
}

function adminAuth(app: FastifyInstance): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' })}`,
  };
}

test('abnormal=1 透传到 SQL 层并携带 now；非法值 400', async () => {
  await withCapture(async (app, capture) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?abnormal=1',
      headers: adminAuth(app),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(capture.filter?.abnormalOnly, true);
    assert.ok(capture.filter?.now instanceof Date);

    await app.inject({ method: 'GET', url: '/api/admin/orders', headers: adminAuth(app) });
    assert.equal(capture.filter?.abnormalOnly, false);

    const bad = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?abnormal=2',
      headers: adminAuth(app),
    });
    assert.equal(bad.statusCode, 400);
  });
});
