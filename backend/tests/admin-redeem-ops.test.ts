/**
 * 管理端兑换码扩展接口测试（本地隔离，不连真实数据库）
 *
 * 覆盖：批次汇总 / 核销记录（含发放流水关联）/ CSV 导出（打码口径 + 内容头）+ 认证
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import {
  setRedeemAdminOpsFactoryForTest,
  type RedeemAdminOps,
  type RedeemBatchStat,
  type RedeemRedemptionRow,
} from '../src/lib/redeem-admin-data.js';
import { setRedeemOpsFactoryForTest } from '../src/lib/redeem-data.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

/* ---------------- 内存数据面 ---------------- */

interface AdminStore {
  batches: RedeemBatchStat[];
  redemptions: RedeemRedemptionRow[];
  captured: { redemptionFilter?: Record<string, unknown> };
}

function makeMemoryOps(store: AdminStore): RedeemAdminOps {
  return {
    async batchStats() {
      return store.batches;
    },
    async listRedemptions(filter) {
      store.captured.redemptionFilter = { ...filter };
      const keyword = filter.keyword ?? '';
      const filtered = keyword
        ? store.redemptions.filter(
            (r) => r.code.includes(keyword) || (r.usedBy ?? '').includes(keyword),
          )
        : store.redemptions;
      const rows = filtered.slice(filter.skip, filter.skip + filter.take);
      return { rows, total: filtered.length };
    },
  };
}

/* ---------------- 脚手架 ---------------- */

async function withStore(store: AdminStore, fn: (app: FastifyInstance) => Promise<void>): Promise<void> {
  __setPrismaForTest({} as unknown as PrismaClient);
  setRedeemAdminOpsFactoryForTest(() => makeMemoryOps(store));
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setRedeemAdminOpsFactoryForTest(null);
  }
}

function adminAuth(app: FastifyInstance, role: 'admin' | 'super_admin' = 'admin'): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role, typ: 'admin' })}`,
  };
}

function userAuth(app: FastifyInstance): Record<string, string> {
  return { authorization: `Bearer ${app.jwt.sign({ sub: 'user-1', typ: 'user' })}` };
}

/* ---------------- 认证 ---------------- */

test('批次/核销记录/导出接口未携带令牌一律 401', async () => {
  await withStore({ batches: [], redemptions: [], captured: {} }, async (app) => {
    for (const url of ['/api/admin/redeems/batches', '/api/admin/redeems/redemptions', '/api/admin/redeems/export']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 401, `${url} 应返回 401`);
      assert.equal((res.json() as { code: string }).code, 'UNAUTHORIZED');
    }
  });
});

test('用户令牌访问兑换码管理接口返回 403', async () => {
  await withStore({ batches: [], redemptions: [], captured: {} }, async (app) => {
    for (const url of ['/api/admin/redeems/batches', '/api/admin/redeems/redemptions', '/api/admin/redeems/export']) {
      const res = await app.inject({ method: 'GET', url, headers: userAuth(app) });
      assert.equal(res.statusCode, 403, `${url} 应返回 403`);
    }
  });
});

/* ---------------- 批次汇总 ---------------- */

test('批次汇总：按批次返回各状态数量，未分批以 null 表示', async () => {
  const store: AdminStore = {
    captured: {},
    batches: [
      {
        batch: 'spring-2026',
        total: 10,
        active: 6,
        used: 3,
        disabled: 1,
        days: 7,
        firstCreatedAt: new Date('2026-03-01T00:00:00Z'),
        lastCreatedAt: new Date('2026-03-02T00:00:00Z'),
      },
      {
        batch: null,
        total: 2,
        active: 2,
        used: 0,
        disabled: 0,
        days: 30,
        firstCreatedAt: new Date('2026-04-01T00:00:00Z'),
        lastCreatedAt: new Date('2026-04-01T00:00:00Z'),
      },
    ],
    redemptions: [],
  };
  await withStore(store, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/redeems/batches', headers: adminAuth(app) });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { items: Array<Record<string, unknown>> };
    assert.equal(body.items.length, 2);
    assert.equal(body.items[0]?.batch, 'spring-2026');
    assert.equal(body.items[0]?.used, 3);
    assert.equal(body.items[1]?.batch, null, '未分批应为 null');
    assert.equal(body.items[1]?.days, 30);
  });
});

/* ---------------- 核销记录 ---------------- */

test('核销记录：分页 + 关键字过滤，返回发放流水信息', async () => {
  const store: AdminStore = {
    batches: [],
    captured: {},
    redemptions: [
      {
        code: 'PM-AB2C-D3EF-GH45',
        days: 7,
        usedBy: 'user-1',
        usedAt: new Date('2026-05-01T08:00:00Z'),
        grantDays: 7,
        beforeExpireAt: null,
        afterExpireAt: new Date('2026-05-08T08:00:00Z'),
        grantedAt: new Date('2026-05-01T08:00:00Z'),
      },
      {
        code: 'PM-ZZ2C-D3EF-GH45',
        days: 30,
        usedBy: 'user-2',
        usedAt: new Date('2026-05-02T08:00:00Z'),
        grantDays: null,
        beforeExpireAt: null,
        afterExpireAt: null,
        grantedAt: null,
      },
    ],
  };
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/redeems/redemptions?page=1&pageSize=1',
      headers: adminAuth(app),
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      items: Array<Record<string, unknown>>;
      total: number;
      page: number;
      pageSize: number;
    };
    assert.equal(body.total, 2);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.code, 'PM-AB2C-D3EF-GH45');
    assert.equal(body.items[0]?.grantDays, 7);
    assert.equal(body.pageSize, 1);

    const kw = await app.inject({
      method: 'GET',
      url: '/api/admin/redeems/redemptions?keyword=user-2',
      headers: adminAuth(app),
    });
    assert.equal(kw.statusCode, 200);
    const kwBody = kw.json() as { items: Array<Record<string, unknown>>; total: number };
    assert.equal(kwBody.total, 1);
    assert.equal(kwBody.items[0]?.usedBy, 'user-2');
    assert.deepEqual(store.captured.redemptionFilter, { keyword: 'user-2', skip: 0, take: 20 });
  });
});

/* ---------------- CSV 导出 ---------------- */

test('CSV 导出：active 码保留完整，已核销码打码，带 BOM 与下载头', async () => {
  // 导出走 getRedeemOps().redeem.listForAdmin（redeem-data 层），注入其工厂
  const listRows = [
    {
      id: 'rc-1',
      code: 'PM-AB2C-D3EF-GH45',
      days: 7,
      status: 'active' as const,
      note: '渠道A',
      batch: 'spring',
      usedBy: null,
      usedAt: null,
      createdAt: new Date('2026-03-01T00:00:00Z'),
      updatedAt: new Date('2026-03-01T00:00:00Z'),
    },
    {
      id: 'rc-2',
      code: 'PM-ZZ2C-D3EF-GH45',
      days: 30,
      status: 'used' as const,
      note: null,
      batch: 'spring',
      usedBy: 'user-2',
      usedAt: new Date('2026-05-02T08:00:00Z'),
      createdAt: new Date('2026-03-01T00:00:00Z'),
      updatedAt: new Date('2026-05-02T08:00:00Z'),
    },
  ];
  setRedeemOpsFactoryForTest(() => ({
    redeem: {
      findByCode: async () => null,
      consume: async () => false,
      createBatch: async () => ({ inserted: 0, skipped: 0 }),
      listForAdmin: async (filter: { status?: string }) => {
        const rows = filter.status ? listRows.filter((r) => r.status === filter.status) : listRows;
        return { rows, total: rows.length };
      },
      findById: async () => null,
      disable: async () => false,
    },
  }));

  await withStore({ batches: [], redemptions: [], captured: {} }, async (app) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/redeems/export?status=active',
      headers: adminAuth(app),
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.headers['content-type'] as string, /text\/csv/);
    assert.match(res.headers['content-disposition'] as string, /redeem-codes-\d{8}\.csv/);
    const text = res.body;
    assert.ok(text.startsWith('\uFEFF'), '应带 UTF-8 BOM');
    const lines = text.slice(1).split('\r\n');
    assert.equal(lines[0], '兑换码,天数,状态,批次,备注,兑换用户,兑换时间,创建时间');
    assert.equal(lines[1], 'PM-AB2C-D3EF-GH45,7,可兑换,spring,渠道A,,,2026-03-01T00:00:00.000Z');

    // 不过滤时已核销码应打码
    const all = await app.inject({ method: 'GET', url: '/api/admin/redeems/export', headers: adminAuth(app) });
    assert.ok(all.body.includes('PM-ZZ2C-****-GH45'), '已核销码应打码');
    assert.ok(!all.body.includes('PM-ZZ2C-D3EF-GH45'), '明文不应出现在导出中');
    assert.ok(all.body.includes('已核销'));
  });

  setRedeemOpsFactoryForTest(null);
});
