/**
 * 兑换码测试（本地隔离，不连真实数据库）
 *
 * 覆盖：正常兑换与顺延 / 幂等与并发抢占 / 码状态（已用/停用/不存在/格式）/
 *       发奖失败事务回滚（码不被烧掉）/ 管理端批次生成与停用 / 列表打码 / 未登录拒绝
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import type { InviteTxClient } from '../src/lib/invite.js';
import {
  setRedeemOpsFactoryForTest,
  type NewRedeemCode,
  type RedeemAdminFilter,
  type RedeemCodeRow,
  type RedeemOps,
} from '../src/lib/redeem-data.js';
import {
  createRedeemBatch,
  disableRedeemCode,
  generateRedeemCode,
  isValidRedeemCodeFormat,
  normalizeRedeemCode,
} from '../src/lib/redeem.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const DAY_MS = 24 * 60 * 60 * 1000;

/* ---------------- 内存数据面 ---------------- */

interface Store {
  users: Map<string, { id: string }>;
  codes: RedeemCodeRow[];
  entitlements: Array<Record<string, unknown>>;
  grants: Array<Record<string, unknown>>;
  /** >0 时下一次权益写入抛错（验证事务回滚） */
  failGrants: number;
}

function createStore(): Store {
  return { users: new Map(), codes: [], entitlements: [], grants: [], failGrants: 0 };
}

function addCode(store: Store, code: string, days: number, status: RedeemCodeRow['status'] = 'active'): RedeemCodeRow {
  const row: RedeemCodeRow = {
    id: 'rc_' + (store.codes.length + 1) + '_' + code,
    code,
    days,
    status,
    note: null,
    batch: 'test',
    usedBy: null,
    usedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  store.codes.push(row);
  return row;
}

function matchRow(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if (c.gt !== undefined) {
        if (!(value instanceof Date) || value.getTime() <= (c.gt as Date).getTime()) return false;
      }
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

function makeMemoryRedeemOps(store: Store): RedeemOps {
  return {
    redeem: {
      findByCode: async (code) => {
        const row = store.codes.find((c) => c.code === code);
        return row ? { ...row } : null;
      },
      // 无 await 的同步 check-and-set：在事件循环内原子，验证并发抢占
      consume: async (code, usedBy, usedAt) => {
        const row = store.codes.find((c) => c.code === code);
        if (!row || row.status !== 'active') return false;
        row.status = 'used';
        row.usedBy = usedBy;
        row.usedAt = usedAt;
        row.updatedAt = usedAt;
        return true;
      },
      createBatch: async (rows: NewRedeemCode[]) => {
        let inserted = 0;
        let skipped = 0;
        for (const row of rows) {
          if (store.codes.some((c) => c.code === row.code)) {
            skipped += 1;
            continue;
          }
          store.codes.push({
            id: row.id,
            code: row.code,
            days: row.days,
            status: 'active',
            note: row.note,
            batch: row.batch,
            usedBy: null,
            usedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          inserted += 1;
        }
        return { inserted, skipped };
      },
      listForAdmin: async (filter: RedeemAdminFilter) => {
        const rows = store.codes.filter((c) => {
          if (filter.status && c.status !== filter.status) return false;
          if (filter.batch && c.batch !== filter.batch) return false;
          if (filter.code && c.code !== filter.code) return false;
          return true;
        });
        return { rows: rows.slice(filter.skip, filter.skip + filter.take).map((c) => ({ ...c })), total: rows.length };
      },
      findById: async (id) => {
        const row = store.codes.find((c) => c.id === id);
        return row ? { ...row } : null;
      },
      disable: async (id, at) => {
        const row = store.codes.find((c) => c.id === id);
        if (!row || row.status !== 'active') return false;
        row.status = 'disabled';
        row.updatedAt = at;
        return true;
      },
    },
  };
}

/** 极简 Prisma 替身：支持 userEntitlement / vipGrantLog / $transaction（快照回滚） */
function makePrisma(store: Store): PrismaClient {
  const userEntitlement = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      const rows = store.entitlements.filter((e) => matchRow(e, where));
      rows.sort((a, b) => (b.expiresAt as Date).getTime() - (a.expiresAt as Date).getTime());
      return rows[0] ? { ...rows[0] } : null;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      if (store.failGrants > 0) {
        store.failGrants -= 1;
        throw new Error('模拟权益写入失败');
      }
      const row = { id: 'ue-' + (store.entitlements.length + 1), createdAt: new Date(), ...data };
      store.entitlements.push(row);
      return { ...row };
    },
  };
  const vipGrantLog = {
    count: async ({ where }: { where: Record<string, unknown> }) =>
      store.grants.filter((g) => matchRow(g, where)).length,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const duplicated = store.grants.some(
        (g) => g.relatedRecordId === data.relatedRecordId && g.userId === data.userId,
      );
      if (duplicated) {
        return Object.assign(new Error('dup'), { code: 'P2002' });
      }
      const row = { id: 'vgl-' + (store.grants.length + 1), createdAt: new Date(), ...data };
      store.grants.push(row);
      return { ...row };
    },
  };

  return {
    userEntitlement,
    vipGrantLog,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      // 快照：事务内任何失败都整体回滚（还原码/权益/流水），验证「码不被烧掉」
      // failGrants 是故障注入开关（非业务数据），不参与回滚
      const codesSnapshot = store.codes.map((c) => ({ ...c }));
      const entSnapshot = store.entitlements.map((e) => ({ ...e }));
      const grantSnapshot = store.grants.map((g) => ({ ...g }));
      try {
        return await fn({ userEntitlement, vipGrantLog, $queryRaw: async () => [] });
      } catch (error) {
        store.codes = codesSnapshot;
        store.entitlements = entSnapshot;
        store.grants = grantSnapshot;
        throw error;
      }
    },
    $queryRaw: async () => [],
  } as unknown as PrismaClient;
}

/* ---------------- 脚手架 ---------------- */

let currentStore: Store | null = null;

async function withStore(store: Store, fn: (app: FastifyInstance) => Promise<void>): Promise<void> {
  currentStore = store;
  const fake = makePrisma(store);
  __setPrismaForTest(fake);
  setRedeemOpsFactoryForTest(() => makeMemoryRedeemOps(store));
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setRedeemOpsFactoryForTest(null);
    currentStore = null;
  }
}

function auth(app: FastifyInstance, userId: string): Record<string, string> {
  return { authorization: `Bearer ${app.jwt.sign({ sub: userId, typ: 'user' })}` };
}

function adminAuth(app: FastifyInstance): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' })}`,
  };
}

function addUser(store: Store, id: string): void {
  store.users.set(id, { id });
}

/* ---------------- 单元：格式与生成 ---------------- */

test('兑换1：码格式规范化（小写/空格可接受，非法格式拒绝）', () => {
  assert.equal(normalizeRedeemCode(' pm-ab2c-d3ef-gh45 '), 'PM-AB2C-D3EF-GH45');
  assert.equal(isValidRedeemCodeFormat('PM-AB2C-D3EF-GH45'), true);
  assert.equal(isValidRedeemCodeFormat('PMAB2CD3EFGH45'), true);
  assert.equal(isValidRedeemCodeFormat('PM-AB2C-D3EF-GH4'), false);
  assert.equal(isValidRedeemCodeFormat('PM-AB0C-D3EF-GH45'), false, '字母表不含 0');
  assert.equal(isValidRedeemCodeFormat('xx-1234'), false);

  const code = generateRedeemCode();
  assert.match(code, /^PM(-?[A-HJ-KM-NP-Z2-9]{4}){3}$/);
});

/* ---------------- 用户端兑换 ---------------- */

test('兑换2：正常兑换发放会员（source=redeem、role 为空、不占邀请额度）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addCode(store, 'PM-AB2C-D3EF-GH45', 30);
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: ' pm-ab2c-d3ef-gh45 ' },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.days, 30);
    assert.ok(body.afterExpireAt);

    const row = store.codes[0];
    assert.ok(row, '兑换码记录应存在');
    assert.equal(row.status, 'used');
    assert.equal(row.usedBy, 'user-1');

    assert.equal(store.entitlements.length, 1);
    assert.equal(store.entitlements[0]?.source, 'redeem');
    assert.equal(store.grants.length, 1);
    assert.equal(store.grants[0]?.source, 'redeem');
    assert.equal(store.grants[0]?.role, null);
    assert.equal(store.grants[0]?.relatedRecordId, 'redeem:PM-AB2C-D3EF-GH45');
  });
});

test('兑换3：已有会员时兑换顺延（不覆盖原到期时间）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addCode(store, 'PM-AA2C-D3EF-GH45', 7);
  const currentExpire = new Date(Date.now() + 10 * DAY_MS);
  store.entitlements.push({
    id: 'ue-pre',
    userId: 'user-1',
    type: 'membership',
    themeId: null,
    source: 'payment',
    status: 'active',
    startsAt: new Date(),
    expiresAt: currentExpire,
  });
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AA2C-D3EF-GH45' },
    });
    assert.equal(res.statusCode, 200);
    const row = store.entitlements[store.entitlements.length - 1];
    assert.ok(row, '兑换后应新增一条权益记录');
    assert.equal(
      (row.expiresAt as Date).getTime(),
      currentExpire.getTime() + 7 * DAY_MS,
      '必须在原到期时间上顺延',
    );
  });
});

test('兑换4：同一码重复提交不重复发放（409 + 无第二条权益）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addCode(store, 'PM-AB2C-D3EF-GH45', 7);
  await withStore(store, async (app) => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(first.statusCode, 200);

    const second = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(second.statusCode, 409);
    assert.equal(second.json().code, 'REDEEM_CODE_USED');
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.grants.length, 1);
  });
});

test('兑换5：并发兑换同一码只有一人成功', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addUser(store, 'user-2');
  addCode(store, 'PM-AB2C-D3EF-GH45', 7);
  await withStore(store, async (app) => {
    const results = await Promise.all([
      app.inject({ method: 'POST', url: '/api/public/redeem', headers: auth(app, 'user-1'), payload: { code: 'PM-AB2C-D3EF-GH45' } }),
      app.inject({ method: 'POST', url: '/api/public/redeem', headers: auth(app, 'user-2'), payload: { code: 'PM-AB2C-D3EF-GH45' } }),
    ]);
    const ok = results.filter((r) => r.statusCode === 200);
    const conflict = results.filter((r) => r.statusCode === 409);
    assert.equal(ok.length, 1, '只能成功一人');
    assert.equal(conflict.length, 1);
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.grants.length, 1);
  });
});

test('兑换6：不存在 / 已停用 / 格式非法 / 未登录 的拒绝路径', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addCode(store, 'PM-AB2C-D3EF-GH45', 7, 'disabled');
  await withStore(store, async (app) => {
    const notFound = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-ZZ9Z-ZZ9Z-ZZ9Z' },
    });
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.json().code, 'REDEEM_CODE_NOT_FOUND');

    const disabled = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(disabled.statusCode, 409);
    assert.equal(disabled.json().code, 'REDEEM_CODE_DISABLED');

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'hello' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, 'REDEEM_CODE_INVALID');

    const anon = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(anon.statusCode, 401);
  });
});

test('兑换7：发奖失败事务回滚，码不被烧掉（重试可成功）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addCode(store, 'PM-AB2C-D3EF-GH45', 7);
  store.failGrants = 1;
  await withStore(store, async (app) => {
    const failed = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(failed.statusCode, 500);
    assert.equal(store.codes[0]?.status, 'active', '事务回滚后码必须仍是 active');
    assert.equal(store.entitlements.length, 0);

    // 重试成功
    const retry = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(store.codes[0]?.status, 'used');
    assert.equal(store.entitlements.length, 1);
  });
});

/* ---------------- 管理端 ---------------- */

test('兑换8：批次生成（数量/天数/唯一性），生成后立即可兑换', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/redeems',
      headers: adminAuth(app),
      payload: { count: 5, days: 7, batch: 'launch', note: '首发批次' },
    });
    assert.equal(created.statusCode, 200);
    const body = created.json();
    assert.equal(body.codes.length, 5);
    assert.equal(body.inserted, 5);
    assert.equal(body.skipped, 0);
    assert.equal(new Set(body.codes).size, 5, '批次内码唯一');

    // 非法参数
    const badCount = await app.inject({
      method: 'POST',
      url: '/api/admin/redeems',
      headers: adminAuth(app),
      payload: { count: 500, days: 7 },
    });
    assert.equal(badCount.statusCode, 400);

    // 用户兑换其中一枚
    const redeemRes = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: body.codes[0] },
    });
    assert.equal(redeemRes.statusCode, 200);
    assert.equal(redeemRes.json().days, 7);
  });
});

test('兑换9：停用 active 码生效；used 码不可停用；列表对非 active 码打码', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  const target = addCode(store, 'PM-AB2C-D3EF-GH45', 7);
  const used = addCode(store, 'PM-CD3E-FGH4-JK56', 30, 'used');
  void used;
  await withStore(store, async (app) => {
    const disableRes = await app.inject({
      method: 'POST',
      url: `/api/admin/redeems/${encodeURIComponent(target.id)}/disable`,
      headers: adminAuth(app),
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json().status, 'disabled');

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/redeems',
      headers: adminAuth(app),
    });
    assert.equal(list.statusCode, 200);
    const items = list.json().items as Array<{ code: string; status: string }>;
    const disabledItem = items.find((i) => i.code.startsWith('PM-AB2C'));
    assert.ok(disabledItem);
    assert.match(disabledItem.code, /\*\*\*\*/, '停用后的码必须打码展示');

    const userRes = await app.inject({
      method: 'POST',
      url: '/api/public/redeem',
      headers: auth(app, 'user-1'),
      payload: { code: 'PM-AB2C-D3EF-GH45' },
    });
    assert.equal(userRes.statusCode, 409);

    // used 码不可停用
    const usedRow = store.codes.find((c) => c.status === 'used');
    assert.ok(usedRow);
    const disableUsed = await app.inject({
      method: 'POST',
      url: `/api/admin/redeems/${encodeURIComponent(usedRow.id)}/disable`,
      headers: adminAuth(app),
    });
    assert.equal(disableUsed.statusCode, 409);
  });
});

test('兑换10：普通用户令牌不能访问管理端兑换码接口', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    const asUser = await app.inject({
      method: 'GET',
      url: '/api/admin/redeems',
      headers: auth(app, 'user-1'),
    });
    assert.equal(asUser.statusCode, 403);

    const anon = await app.inject({ method: 'GET', url: '/api/admin/redeems' });
    assert.equal(anon.statusCode, 401);
  });
});
