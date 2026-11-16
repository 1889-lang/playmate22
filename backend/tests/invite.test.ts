/**
 * 邀请好友奖励功能测试（20 个场景 + 后台列表 + 时区工具 = 22 例）
 *
 * 测试策略：
 *   - 注入有状态内存 Prisma 替身（唯一约束语义模拟 P2002），不连真实数据库
 *   - 接口层用 app.inject 走真实 Fastify 管道；核心发奖逻辑直接调用 lib 函数
 *   - 所有测试数据独立构造，不污染真实用户
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import {
  registerCheckInForInvite,
  completeInviteAndReward,
  grantInviteReward,
  retryPendingInviteRewards,
  consecutiveDayStreak,
  rewardRetryDelayMs,
  ensureInviteCode,
  shanghaiDateKey,
  type InviteTxClient,
} from '../src/lib/invite.js';
import {
  setInviteOpsFactoryForTest,
  type ActivitySessionRow,
  type InviteOps,
  type InviteRewardTaskRow,
} from '../src/lib/invite-data.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const DAY_MS = 24 * 60 * 60 * 1000;

/* ---------------- 内存数据面 ---------------- */

interface FakeUser {
  id: string;
  inviteCode: string | null;
  status: string;
  createdAt: Date;
}

interface FakeInvite {
  id: string;
  inviterId: string;
  inviteeId: string;
  inviteCode: string;
  boundAt: Date;
  deadlineAt: Date;
  validDaysCount: number;
  status: string;
  rewardedAt: Date | null;
  inviterRewarded: boolean;
  inviterSkipReason: string | null;
}

function createStore() {
  return {
    users: new Map<string, FakeUser>(),
    invites: new Map<string, FakeInvite>(),
    entitlements: [] as Array<Record<string, unknown>>,
    grants: [] as Array<Record<string, unknown>>,
    records: [] as Array<Record<string, unknown>>,
    /** 活动参与凭证（P1）：模拟服务端签发 */
    sessions: [] as ActivitySessionRow[],
    /** 发奖补偿任务（P6） */
    tasks: [] as InviteRewardTaskRow[],
    inviteSeq: 0,
    sessionSeq: 0,
    /** 模拟「发奖事务失败」的次数：>0 时下一次写权益抛错 */
    failGrants: 0,
  };
}
type Store = ReturnType<typeof createStore>;

function p2002(): Error & { code: string } {
  return Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
}

function project(row: Record<string, unknown>, select?: Record<string, boolean>) {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (select[key]) out[key] = row[key];
  }
  return out;
}

function makePrisma(store: Store): PrismaClient {
  // ---- 事务与行锁模拟（AsyncLocalStorage 定位当前事务） ----
  // 目的不是复刻 MySQL，而是让内存替身具备「SELECT ... FOR UPDATE 串行化」的语义，
  // 以便对 completeInviteAndReward 的加锁顺序与超额行为做回归测试。
  const txContext = new AsyncLocalStorage<Array<() => void>>();
  const inviterLocks = new Map<string, Promise<void>>();
  const lockOrder: string[] = [];

  async function acquireInviterLock(inviterId: string): Promise<() => void> {
    const previous = inviterLocks.get(inviterId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    inviterLocks.set(inviterId, previous.then(() => held));
    await previous; // 前一个持有者提交后才能继续 —— 等价于 FOR UPDATE 阻塞
    return () => {
      release();
      if (inviterLocks.get(inviterId) === held) inviterLocks.delete(inviterId);
    };
  }

  const user = {
    findUnique: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
      let found: FakeUser | undefined;
      if (where.id) found = store.users.get(where.id as string);
      else if (where.inviteCode) {
        for (const u of store.users.values()) {
          if (u.inviteCode === where.inviteCode) { found = u; break; }
        }
      }
      return found ? project(found as unknown as Record<string, unknown>, select) : null;
    },
    update: async ({ where, data, select }: { where: Record<string, unknown>; data: Record<string, unknown>; select?: Record<string, boolean> }) => {
      const target = store.users.get(where.id as string);
      if (!target) throw new Error('user not found');
      if (data.inviteCode !== undefined && data.inviteCode !== null) {
        for (const u of store.users.values()) {
          if (u.inviteCode === data.inviteCode && u.id !== target.id) throw p2002();
        }
        target.inviteCode = data.inviteCode as string;
      }
      return project(target as unknown as Record<string, unknown>, select);
    },
  };

  const inviteRecord = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => {
      for (const inv of store.invites.values()) {
        if (matchInvite(inv, where)) return { ...(inv as unknown as Record<string, unknown>) };
      }
      return null;
    },
    findMany: async ({ where }: { where: Record<string, unknown> }) => {
      const rows: Array<Record<string, unknown>> = [];
      for (const inv of store.invites.values()) {
        if (matchInvite(inv, where)) rows.push({ ...(inv as unknown as Record<string, unknown>) });
      }
      return rows;
    },
    count: async ({ where }: { where: Record<string, unknown> }) => {
      let n = 0;
      for (const inv of store.invites.values()) if (matchInvite(inv, where)) n += 1;
      return n;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      for (const inv of store.invites.values()) {
        if (inv.inviteeId === data.inviteeId) throw p2002();
      }
      store.inviteSeq += 1;
      const id = 'inv-' + store.inviteSeq;
      const row: FakeInvite = {
        id,
        inviterId: data.inviterId as string,
        inviteeId: data.inviteeId as string,
        inviteCode: data.inviteCode as string,
        boundAt: data.boundAt as Date,
        deadlineAt: data.deadlineAt as Date,
        validDaysCount: (data.validDaysCount as number) ?? 0,
        status: (data.status as string) ?? 'pending',
        rewardedAt: (data.rewardedAt as Date | null) ?? null,
        inviterRewarded: (data.inviterRewarded as boolean) ?? false,
        inviterSkipReason: (data.inviterSkipReason as string | null) ?? null,
      };
      store.invites.set(id, row);
      return { ...(row as unknown as Record<string, unknown>) };
    },
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const inv = store.invites.get(where.id as string);
      if (!inv) throw new Error('invite not found');
      Object.assign(inv, data);
      return { ...(inv as unknown as Record<string, unknown>) };
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0;
      for (const inv of store.invites.values()) {
        if (!matchInvite(inv, where)) continue;
        Object.assign(inv, data);
        count += 1;
      }
      return { count };
    },
  };

  function matchInvite(inv: FakeInvite, where: Record<string, unknown>): boolean {
    // 支持 OR 分支（后台「只看异常」筛选用到）
    if (Array.isArray(where.OR)) {
      const any = (where.OR as Array<Record<string, unknown>>).some((sub) => matchInvite(inv, sub));
      if (!any) return false;
    }
    for (const [key, cond] of Object.entries(where)) {
      if (key === 'OR') continue;
      const value = (inv as unknown as Record<string, unknown>)[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        const c = cond as Record<string, unknown>;
        if (c.not !== undefined && value === c.not) return false;
        if (c.gte !== undefined && (value as Date).getTime() < (c.gte as Date).getTime()) return false;
        if (c.lte !== undefined && (value as Date).getTime() > (c.lte as Date).getTime()) return false;
        if (c.gt !== undefined && (value as Date).getTime() <= (c.gt as Date).getTime()) return false;
        if (c.lt !== undefined && (value as Date).getTime() >= (c.lt as Date).getTime()) return false;
        if (c.in !== undefined && !(c.in as unknown[]).includes(value)) return false;
        continue;
      }
      if (value !== cond) return false;
    }
    return true;
  }

  const vipGrantLog = {
    findMany: async ({
      where,
      skip,
      take,
      orderBy,
    }: {
      where: Record<string, unknown>;
      skip?: number;
      take?: number;
      orderBy?: Array<Record<string, string>>;
    }) => {
      let rows = store.grants.filter((g) => matchRow(g, where));
      const order = orderBy?.[0] ?? {};
      const field = Object.keys(order)[0];
      if (field) {
        const dir = order[field] === 'asc' ? 1 : -1;
        rows = rows
          .slice()
          .sort((a, b) => {
            const av = a[field];
            const bv = b[field];
            const an = av instanceof Date ? av.getTime() : av;
            const bn = bv instanceof Date ? bv.getTime() : bv;
            if (an === bn) return 0;
            return (an as number) < (bn as number) ? -dir : dir;
          });
      }
      const start = skip ?? 0;
      const sliced = take ? rows.slice(start, start + take) : rows.slice(start);
      return sliced.map((row) => ({ ...row }));
    },
    count: async ({ where }: { where: Record<string, unknown> }) => {
      // 记录「额度统计」发生的时点，用于断言它在加锁之后
      if (where.role === 'inviter') lockOrder.push('count:' + String(where.userId));
      let n = 0;
      for (const g of store.grants) if (matchRow(g, where)) n += 1;
      return n;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      for (const g of store.grants) {
        if (g.relatedRecordId === data.relatedRecordId && g.userId === data.userId) throw p2002();
      }
      const row = { id: 'vgl-' + (store.grants.length + 1), createdAt: new Date(), ...data };
      store.grants.push(row);
      return { ...row };
    },
  };

  const userEntitlement = {
    findFirst: async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: Array<Record<string, string>> }) => {
      const rows = store.entitlements.filter((e) => matchRow(e, where));
      if (orderBy && orderBy[0] && orderBy[0].expiresAt === 'desc') {
        rows.sort((a, b) => (b.expiresAt as Date).getTime() - (a.expiresAt as Date).getTime());
      }
      return rows[0] ? { ...rows[0] } : null;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      // 故障注入：模拟「发奖事务里写权益失败」，用于验证 P6 补偿链路
      if (store.failGrants > 0) {
        store.failGrants -= 1;
        throw new Error('模拟发奖事务失败');
      }
      const row = { id: 'ue-' + (store.entitlements.length + 1), createdAt: new Date(), ...data };
      store.entitlements.push(row);
      return { ...row };
    },
  };

  const activityRecord = {
    findMany: async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) => {
      const rows = store.records.filter((r) => matchRow(r, where));
      return rows.map((r) => project(r, select));
    },
    count: async ({ where }: { where: Record<string, unknown> }) => {
      let n = 0;
      for (const r of store.records) if (matchRow(r, where)) n += 1;
      return n;
    },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const legacyId = (where as { legacyId?: string }).legacyId;
      if (legacyId) {
        const byLegacy = store.records.find((r) => (r as { legacyId?: string }).legacyId === legacyId);
        return byLegacy ? { ...byLegacy } : null;
      }
      const id = (where as { id?: string }).id;
      if (id) {
        const byId = store.records.find((r) => (r as { id?: string }).id === id);
        return byId ? { ...byId } : null;
      }
      return null;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: 'rec-' + (store.records.length + 1), createdAt: new Date(), ...data };
      store.records.push(row);
      return { ...row };
    },
  };

  function matchRow(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      const value = row[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        const c = cond as Record<string, unknown>;
        if (c.gte !== undefined && (value as Date).getTime() < (c.gte as Date).getTime()) return false;
        if (c.lte !== undefined && (value as Date).getTime() > (c.lte as Date).getTime()) return false;
        if (c.gt !== undefined && (value as Date).getTime() <= (c.gt as Date).getTime()) return false;
        if (c.lt !== undefined && (value as Date).getTime() >= (c.lt as Date).getTime()) return false;
        continue;
      }
      if (value !== cond) return false;
    }
    return true;
  }

  // ---- 事务与行锁模拟结束 ----

  const fake = {
    user,
    inviteRecord,
    vipGrantLog,
    userEntitlement,
    activityRecord,
    activity: {
      // act-01：已审核通过（可参与）；act-02：待安全审核（不可参与）；其它不存在
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        const id = String(where.id ?? '');
        if (id === 'act-01') {
          return { id: 'act-01', title: '测试活动', duration: '5-8分钟', reviewStatus: 'approved' };
        }
        if (id === 'act-02') {
          return { id: 'act-02', title: '未审核活动', duration: '3-5分钟', reviewStatus: 'pending_safety_audit' };
        }
        return null;
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (/FOR\s+UPDATE/i.test(sql)) {
        const inviterId = String(values[0]);
        lockOrder.push('lock:' + inviterId);
        const release = await acquireInviterLock(inviterId);
        const releases = txContext.getStore();
        if (releases) releases.push(release);
        else release();
      }
      return [];
    },
    $executeRaw: async () => 0,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const releases: Array<() => void> = [];
      try {
        return await txContext.run(releases, () => fn(fake));
      } finally {
        // 提交/回滚时统一释放本事务持有的行锁
        for (const release of releases) release();
      }
    },
    /** 测试用：观察加锁顺序（'lock:<id>' 与 'count:<id>' 的先后） */
    __lockOrder: lockOrder,
  };
  // 新表（activity_sessions / invite_reward_tasks）走内存实现，替代原生 SQL
  setInviteOpsFactoryForTest(() => makeMemoryOps(store));

  return fake as unknown as PrismaClient;
}

/* ---------------- 新表的内存实现（P1 凭证 / P6 发奖任务） ---------------- */

/**
 * 与 createPrismaInviteOps 行为对齐的内存实现：
 *   - 唯一约束、条件消费、任务幂等入队、到期筛选、原子领取的语义保持一致
 *   - 不模拟 SQL，只保证业务语义，供路由与事务逻辑复用
 */
function makeMemoryOps(store: Store): InviteOps {
  return {
    session: {
      create: async (row) => {
        store.sessions.push({
          id: row.id,
          userId: row.userId,
          activityId: row.activityId,
          startedAt: row.startedAt,
          expiresAt: row.expiresAt,
          minSeconds: row.minSeconds,
          consumedAt: null,
          verified: false,
          elapsedSeconds: null,
          recordId: null,
        });
      },
      findOpen: async (userId, activityId, now) => {
        const found = store.sessions.find(
          (s) =>
            s.userId === userId &&
            s.activityId === activityId &&
            s.consumedAt === null &&
            s.expiresAt.getTime() > now.getTime(),
        );
        return found ? { ...found } : null;
      },
      findById: async (id) => {
        const found = store.sessions.find((s) => s.id === id);
        return found ? { ...found } : null;
      },
      consume: async (id, data) => {
        const found = store.sessions.find((s) => s.id === id);
        if (!found || found.consumedAt) return false;
        found.consumedAt = data.consumedAt;
        found.verified = data.verified;
        found.elapsedSeconds = data.elapsedSeconds;
        found.recordId = data.recordId;
        return true;
      },
      listVerifiedDays: async (userId, from, to) => {
        const days = store.sessions
          .filter(
            (s) =>
              s.userId === userId &&
              s.verified &&
              s.startedAt.getTime() >= from.getTime() &&
              s.startedAt.getTime() <= to.getTime(),
          )
          .map((s) => shanghaiDateKey(s.startedAt));
        return Array.from(new Set(days)).sort();
      },
    },
    rewardTask: {
      enqueue: async (inviteRecordId, inviterId, now) => {
        if (store.tasks.some((t) => t.inviteRecordId === inviteRecordId)) return;
        store.tasks.push({
          id: 'irt-' + (store.tasks.length + 1),
          inviteRecordId,
          inviterId,
          state: 'pending',
          attempts: 0,
          lastError: null,
          nextRetryAt: null,
        });
        void now;
      },
      listDue: async (now, limit) =>
        store.tasks
          .filter(
            (t) =>
              (t.state === 'pending' || t.state === 'failed') &&
              (!t.nextRetryAt || t.nextRetryAt.getTime() <= now.getTime()),
          )
          .slice(0, limit)
          .map((t) => ({ ...t })),
      claim: async (id, now, leaseUntil) => {
        const task = store.tasks.find((t) => t.id === id);
        if (!task) return false;
        if (task.state !== 'pending' && task.state !== 'failed') return false;
        if (task.nextRetryAt && task.nextRetryAt.getTime() > now.getTime()) return false;
        task.nextRetryAt = leaseUntil;
        return true;
      },
      listByInviter: async (inviterId) => store.tasks.filter((t) => t.inviterId === inviterId).map((t) => ({ ...t })),
      listByInviteRecords: async (ids) =>
        store.tasks.filter((t) => ids.includes(t.inviteRecordId)).map((t) => ({ ...t })),
      mark: async (id, data) => {
        const task = store.tasks.find((t) => t.id === id);
        if (!task) return;
        task.state = data.state;
        task.attempts = data.attempts;
        task.lastError = data.lastError;
        task.nextRetryAt = data.nextRetryAt;
      },
      countPending: async () =>
        store.tasks.filter((t) => t.state === 'pending' || t.state === 'failed').length,
    },
  };
}

/* ---------------- 测试脚手架 ---------------- */

function addUser(store: Store, id: string, opts?: { createdAt?: Date; inviteCode?: string | null }): FakeUser {
  const u: FakeUser = {
    id,
    inviteCode: opts?.inviteCode ?? null,
    status: 'active',
    createdAt: opts?.createdAt ?? new Date(),
  };
  store.users.set(id, u);
  return u;
}

function addInvite(
  store: Store,
  inviterId: string,
  inviteeId: string,
  opts?: { boundAt?: Date },
): FakeInvite {
  const boundAt = opts?.boundAt ?? new Date();
  const invite: FakeInvite = {
    id: 'inv-' + (store.inviteSeq + 1),
    inviterId,
    inviteeId,
    inviteCode: 'TESTCODE',
    boundAt,
    deadlineAt: new Date(boundAt.getTime() + 7 * DAY_MS),
    validDaysCount: 0,
    status: 'pending',
    rewardedAt: null,
    inviterRewarded: false,
    inviterSkipReason: null,
  };
  store.inviteSeq += 1;
  store.invites.set(invite.id, invite);
  return invite;
}

function addRecord(store: Store, userId: string, playedAt: Date): void {
  store.records.push({ userId, playedAt, activityTitle: '测试打卡' });
}

/**
 * 直接注入一条「已验证」的活动参与凭证（模拟服务端在真实游玩后签发的记录）。
 *
 * 为什么可以直接注入：多自然日场景无法让测试真的等 3 天，凭证是唯一可信来源，
 * 因此在替身 store 里按指定日期造凭证，再走真实打卡接口触发进度计算。
 */
function addVerifiedSession(store: Store, userId: string, startedAt: Date, activityId = 'act-01'): void {
  store.sessionSeq += 1;
  store.sessions.push({
    id: 'pms-t' + store.sessionSeq,
    userId,
    activityId,
    startedAt,
    expiresAt: new Date(startedAt.getTime() + 2 * 3600 * 1000),
    minSeconds: 300,
    consumedAt: new Date(startedAt.getTime() + 330 * 1000),
    verified: true,
    elapsedSeconds: 330,
    recordId: null,
  });
}

/** 通过打卡接口写入一条记录并触发邀请进度（模拟真实链路：当天确实完成过一次活动） */
async function checkIn(
  app: FastifyInstance,
  store: Store,
  userId: string,
  playedAt: Date,
  legacyId: string,
) {
  addVerifiedSession(store, userId, playedAt);
  return app.inject({
    method: 'POST',
    url: '/api/public/records',
    headers: auth(app, userId),
    payload: {
      activityId: 'act-01',
      activityTitle: '测试活动',
      playedAt: playedAt.toISOString(),
      legacyId,
    },
  });
}

function auth(app: FastifyInstance, userId: string): Record<string, string> {
  return { authorization: `Bearer ${app.jwt.sign({ sub: userId, typ: 'user' })}` };
}

function adminAuth(app: FastifyInstance): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' })}`,
  };
}

async function withStore(
  store: Store,
  fn: (app: FastifyInstance, db: InviteTxClient) => Promise<void>,
): Promise<void> {
  const fake = makePrisma(store);
  currentDb = fake as unknown as InviteTxClient;
  __setPrismaForTest(fake);
  const app = await buildApp();
  try {
    await fn(app, currentDb);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    setInviteOpsFactoryForTest(null);
    currentDb = null;
  }
}

let currentDb: InviteTxClient | null = null;

const inviterId = 'user-inviter';
const inviteeId = 'user-invitee';
const NOW = new Date('2026-11-12T08:00:00.000Z'); // 北京时间 16:00

/* ---------------- 场景测试 ---------------- */

test('场景1：邀请人首次访问生成专属邀请码，重复访问不变', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  await withStore(store, async (app) => {
    const r1 = await app.inject({ method: 'GET', url: '/api/public/invite/info', headers: auth(app, inviterId) });
    assert.equal(r1.statusCode, 200);
    const code1 = r1.json().inviteCode;
    assert.match(code1, /^[23456789A-HJ-NP-Z]{8}$/);

    const r2 = await app.inject({ method: 'GET', url: '/api/public/invite/info', headers: auth(app, inviterId) });
    assert.equal(r2.json().inviteCode, code1);
    assert.equal(r2.json().monthlyRewardLimit, 3);
  });
});

test('场景2：新用户通过邀请码注册并绑定成功（截止时间=注册时间+7天）', async () => {
  const store = createStore();
  const inviter = addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  // 新人 2 天前注册 → 截止时间 = 注册时间 + 7 天，只剩 5 天，而不是「绑定后 7 天」
  const inviteeCreatedAt = new Date(Date.now() - 2 * DAY_MS);
  addUser(store, inviteeId, { createdAt: inviteeCreatedAt });
  inviter.inviteCode = 'AB12CD34';
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'ab12cd34' }, // 小写也能匹配（服务端统一大写）
    });
    assert.equal(r.statusCode, 200);
    const invite = r.json().invite;
    assert.equal(invite.status, 'pending');
    assert.equal(invite.validDaysCount, 0);

    // 关键断言：截止时间锚定注册时间，不是绑定时间
    assert.equal(
      new Date(invite.deadlineAt).getTime(),
      inviteeCreatedAt.getTime() + 7 * DAY_MS,
      'deadlineAt 必须等于注册时间 + 7 天',
    );
    const remaining = new Date(invite.deadlineAt).getTime() - new Date(invite.boundAt).getTime();
    // 绑定请求内部取 now，与测试构造时间有毫秒级差异，容差 1 秒
    assert.ok(
      Math.abs(remaining - 5 * DAY_MS) < 1000,
      `绑定时间不影响窗口，剩余应约 5 天（实际 ${remaining}ms）`,
    );
  });
});

test('场景3：注册已满 7 天（无打卡记录）不能绑定', async () => {
  const store = createStore();
  const inviter = addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId, { createdAt: new Date(Date.now() - 10 * DAY_MS) });
  inviter.inviteCode = 'AB12CD34';
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'AB12CD34' },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().code, 'INVITE_WINDOW_CLOSED');
    assert.equal(store.invites.size, 0);
  });
});

test('场景3b：已有打卡记录的老用户不能绑定（不受注册时长影响）', async () => {
  const store = createStore();
  const inviter = addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  // 1 小时前刚注册，但已经打过卡 → 不是新人
  addUser(store, inviteeId, { createdAt: new Date(Date.now() - 3600 * 1000) });
  addRecord(store, inviteeId, new Date(Date.now() - 1800 * 1000));
  inviter.inviteCode = 'AB12CD34';
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'AB12CD34' },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().code, 'NOT_NEW_USER');
    assert.equal(store.invites.size, 0);
  });
});

test('场景3c：注册 6 天 23 小时仍可绑定，窗口只剩 1 小时（不再有 72 小时门槛）', async () => {
  const store = createStore();
  const inviter = addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  const createdAt = new Date(Date.now() - (7 * DAY_MS - 3600 * 1000));
  addUser(store, inviteeId, { createdAt });
  inviter.inviteCode = 'AB12CD34';
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'AB12CD34' },
    });
    assert.equal(r.statusCode, 200, '注册超过 72 小时但仍在 7 天窗口内 → 允许绑定');
    assert.equal(new Date(r.json().invite.deadlineAt).getTime(), createdAt.getTime() + 7 * DAY_MS);
  });
});

test('场景4：同一新人不能绑定第二个邀请人', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  const other = addUser(store, 'user-other', { createdAt: new Date(Date.now() - 30 * DAY_MS), inviteCode: 'ZZ88ZZ88' });
  addUser(store, inviteeId);
  store.users.get(inviterId)!.inviteCode = 'AB12CD34';
  void other;
  await withStore(store, async (app) => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'AB12CD34' },
    });
    assert.equal(ok.statusCode, 200);

    const again = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviteeId),
      payload: { inviteCode: 'ZZ88ZZ88' },
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().code, 'ALREADY_BOUND');
    assert.equal(store.invites.size, 1);
  });
});

test('场景5：不能邀请自己', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(), inviteCode: 'SELF1234' });
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      headers: auth(app, inviterId),
      payload: { inviteCode: 'SELF1234' },
    });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().code, 'SELF_INVITE');
  });
});

test('场景6：同一天打卡多次只计1天', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - DAY_MS) });
  await withStore(store, async (app, db) => {
    await checkIn(app, store, inviteeId, new Date(Date.now() - 3 * 3600 * 1000), 'lg-a');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 2 * 3600 * 1000), 'lg-b');
    const invite = store.invites.get('inv-1')!;
    assert.equal(invite.validDaysCount, 1);
    void db;
  });
});

test('场景7：完成1天、2天时不发奖', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 3 * DAY_MS) });
  await withStore(store, async (app) => {
    await checkIn(app, store, inviteeId, new Date(Date.now() - 2 * DAY_MS), 'lg-d1');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 1 * DAY_MS), 'lg-d2');
    assert.equal(store.invites.get('inv-1')!.validDaysCount, 2);
    assert.equal(store.grants.length, 0);
    assert.equal(store.entitlements.length, 0);
    assert.equal(store.invites.get('inv-1')!.status, 'pending');
  });
});

test('场景8：第3个连续自然日完成 → 邀请人与被邀请人各得 7 天', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    await checkIn(app, store, inviteeId, new Date(Date.now() - 3 * DAY_MS), 'lg-d1');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 2 * DAY_MS), 'lg-d2');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 1 * DAY_MS), 'lg-d3');

    const invite = store.invites.get('inv-1')!;
    assert.equal(invite.status, 'completed');
    assert.ok(invite.rewardedAt);
    assert.equal(invite.validDaysCount, 3);

    // 双方各一条 membership 权益，来源 invite，各 7 天
    const rows = store.entitlements;
    assert.equal(rows.length, 2, '邀请人与被邀请人各得 7 天');
    const inviterRow = rows.find((r) => r.userId === inviterId)!;
    const inviteeRow = rows.find((r) => r.userId === inviteeId)!;
    for (const row of [inviterRow, inviteeRow]) {
      assert.equal(row.type, 'membership');
      assert.equal(row.source, 'invite');
      assert.equal(row.status, 'active');
      const span = (row.expiresAt as Date).getTime() - (row.startsAt as Date).getTime();
      assert.equal(span, 7 * DAY_MS);
    }

    // 流水两条：role 分别为 inviter / invitee，关联同一条邀请记录
    assert.equal(store.grants.length, 2);
    const inviterLog = store.grants.find((g) => g.userId === inviterId)!;
    const inviteeLog = store.grants.find((g) => g.userId === inviteeId)!;
    assert.equal(inviterLog.role, 'inviter');
    assert.equal(inviteeLog.role, 'invitee');
    assert.equal(inviterLog.relatedRecordId, 'inv-1');
    assert.equal(inviteeLog.relatedRecordId, 'inv-1');
    assert.equal(inviterLog.days, 7);
    assert.equal(inviteeLog.days, 7);
    assert.equal(store.invites.get('inv-1')!.inviterRewarded, true);
  });
});

test('场景9：邀请人已有会员时从原到期时间顺延 7 天；被邀请人独立获得 7 天', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  // 邀请人已有一份会员，3 天后到期
  const oldExpire = new Date(Date.now() + 3 * DAY_MS);
  store.entitlements.push({
    id: 'ue-old',
    userId: inviterId,
    type: 'membership',
    source: 'admin',
    status: 'active',
    startsAt: new Date(Date.now() - DAY_MS),
    expiresAt: oldExpire,
  });
  await withStore(store, async (app) => {
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }
    const inviterRows = store.entitlements.filter((e) => e.userId === inviterId && e.source === 'invite');
    assert.equal(inviterRows.length, 1);
    const granted = inviterRows[0]!;
    assert.equal((granted.startsAt as Date).getTime(), oldExpire.getTime(), '从原到期时间起算');
    assert.equal(
      (granted.expiresAt as Date).getTime(),
      oldExpire.getTime() + 7 * DAY_MS,
      '原期限顺延 7 天，未被覆盖或缩短',
    );
    const log = store.grants.find((g) => g.userId === inviterId)!;
    assert.equal((log.beforeExpireAt as Date).getTime(), oldExpire.getTime());
    // 原权益行未被修改
    assert.equal(store.entitlements.find((e) => e.id === 'ue-old')!.expiresAt, oldExpire);
    // 被邀请人也有自己的 7 天（无既有会员，从当前时间起算），不受邀请人顺延影响
    const inviteeRows = store.entitlements.filter((e) => e.userId === inviteeId && e.source === 'invite');
    assert.equal(inviteeRows.length, 1, '被邀请人同样获得 7 天');
    assert.equal(
      (inviteeRows[0]!.expiresAt as Date).getTime() - (inviteeRows[0]!.startsAt as Date).getTime(),
      7 * DAY_MS,
    );
  });
});

test('场景10：邀请人无会员时从当前时间起算', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    const before = Date.now();
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }
    const row = store.entitlements.find((e) => e.userId === inviterId)!;
    assert.ok((row.startsAt as Date).getTime() >= before - 1000);
    assert.ok((row.expiresAt as Date).getTime() >= before + 7 * DAY_MS - 2000);
    const log = store.grants.find((g) => g.userId === inviterId)!;
    assert.equal(log.beforeExpireAt, null);
  });
});

test('场景11：重复触发（完成任务后再次打卡/再次调用）不重复发奖', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app, db) => {
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }
    assert.equal(store.grants.length, 2, '双方各一条流水');

    // 再次打卡（第4天）
    await checkIn(app, store, inviteeId, new Date(Date.now() - 0.5 * DAY_MS), 'lg-d4');
    // 直接重复调用完成逻辑
    await completeInviteAndReward(db, 'inv-1', 3);
    await completeInviteAndReward(db, 'inv-1', 3);

    assert.equal(store.grants.length, 2, '重复调用不增加流水');
    assert.equal(store.entitlements.length, 2, '重复调用不增加权益');
    assert.equal(store.grants.filter((g) => g.userId === inviterId).length, 1, '邀请人只发一次');
    assert.equal(store.grants.filter((g) => g.userId === inviteeId).length, 1, '被邀请人只发一次');
  });
});

test('场景12：超过7天未达标 → 任务过期，后续打卡不再累计', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  const boundAt = new Date(NOW.getTime() - 8 * DAY_MS);
  addInvite(store, inviterId, inviteeId, { boundAt });
  await withStore(store, async (app, db) => {
    // 第 8 天打卡（lib 层直接传未来于截止的时间）
    const result = await registerCheckInForInvite(db, inviteeId, new Date(boundAt.getTime() + 8 * DAY_MS));
    assert.equal(result.expired, true);
    assert.equal(store.invites.get('inv-1')!.status, 'expired');

    // 过期后的打卡不再匹配任务
    const after = await registerCheckInForInvite(db, inviteeId, new Date(boundAt.getTime() + 9 * DAY_MS));
    assert.equal(after.matched, false);
    assert.equal(store.grants.length, 0);
  });
});

test('场景13：邀请人当月达到3次上限后不再获得奖励', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  // 3 个已完成邀请（本月）
  for (let i = 1; i <= 3; i += 1) {
    const invitee = 'user-n' + i;
    addUser(store, inviteeId);
    const inv = addInvite(store, inviterId, invitee, { boundAt: new Date(Date.now() - 5 * DAY_MS) });
    inv.status = 'completed';
    inv.rewardedAt = new Date();
    inv.inviterRewarded = true;
    await withStoreGrantSim(store, inv, invitee);
  }
  // 第 4 个进行中
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }
    const invite = store.invites.get('inv-4')!;
    assert.equal(invite.status, 'completed');
    assert.equal(invite.inviterRewarded, false);
    assert.equal(invite.inviterSkipReason, 'monthly_limit');

    const inviterGrants = store.grants.filter((g) => g.userId === inviterId);
    assert.equal(inviterGrants.length, 3, '邀请人当月只有前3次奖励');
  });
});

/** 辅助：模拟一次已完成的邀请（直接写入双方流水，模拟历史奖励） */
async function withStoreGrantSim(store: Store, inv: FakeInvite, inviteeId: string): Promise<void> {
  const db = makePrisma(store) as unknown as InviteTxClient;
  await db.vipGrantLog.create({
    data: {
      userId: inv.inviterId,
      source: 'invite',
      relatedRecordId: inv.id,
      role: 'inviter',
      days: 7,
      beforeExpireAt: null,
      afterExpireAt: new Date(Date.now() + 7 * DAY_MS),
    },
  });
  await db.vipGrantLog.create({
    data: {
      userId: inviteeId,
      source: 'invite',
      relatedRecordId: inv.id,
      role: 'invitee',
      days: 7,
      beforeExpireAt: null,
      afterExpireAt: new Date(Date.now() + 7 * DAY_MS),
    },
  });
}

test('场景14：邀请人达月度上限时邀请人跳过，被邀请人仍获得 7 天', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  for (let i = 1; i <= 3; i += 1) {
    const invitee = 'user-n' + i;
    addUser(store, inviteeId);
    const inv = addInvite(store, inviterId, invitee, { boundAt: new Date(Date.now() - 5 * DAY_MS) });
    inv.status = 'completed';
    inv.rewardedAt = new Date();
    inv.inviterRewarded = true;
    await withStoreGrantSim(store, inv, invitee);
  }
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }
    const inviteeGrants = store.grants.filter(
      (g) => g.userId === inviteeId && g.source === 'invite',
    );
    assert.equal(inviteeGrants.length, 1, '被邀请人仍获得 7 天（额度只约束邀请人）');
    assert.equal(inviteeGrants[0]!.role, 'invitee');
    assert.equal(
      store.entitlements.filter((e) => e.userId === inviteeId && e.source === 'invite').length,
      1,
      '被邀请人有一条 7 天权益',
    );
    // 邀请人未获得奖励
    assert.equal(
      store.grants.filter((g) => g.userId === inviterId && g.relatedRecordId === 'inv-4').length,
      0,
      '邀请人本月额度已满，本条不发',
    );
    const invite = store.invites.get('inv-4')!;
    assert.equal(invite.status, 'completed', '任务仍算完成');
    assert.equal(invite.inviterSkipReason, 'monthly_limit');
    // 任务状态可追踪（P6）
    const task = store.tasks.find((t) => t.inviteRecordId === 'inv-4')!;
    assert.equal(task.state, 'skipped');
  });
});

test('场景14b：本人作为被邀请人获得的奖励，不占用其邀请他人的月度额度', async () => {
  const store = createStore();
  const hostId = 'user-host';
  const meId = 'user-me';
  addUser(store, hostId, { createdAt: new Date(Date.now() - 40 * DAY_MS) });
  addUser(store, meId, { createdAt: new Date(Date.now() - 20 * DAY_MS) });

  // 我（meId）先作为被邀请人拿到 7 天：流水 role=invitee
  const asInvitee = addInvite(store, hostId, meId, { boundAt: new Date(Date.now() - 10 * DAY_MS) });
  asInvitee.status = 'completed';
  asInvitee.rewardedAt = new Date();
  asInvitee.inviterRewarded = true;
  await withStoreGrantSim(store, asInvitee, meId);

  // 我这个月再邀请 3 位新人，全部完成
  const inviteIds: string[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const newbieId = 'user-m' + i;
    addUser(store, newbieId);
    inviteIds.push(addInvite(store, meId, newbieId, { boundAt: new Date(Date.now() - 4 * DAY_MS) }).id);
  }

  await withStore(store, async (_app, db) => {
    for (const id of inviteIds) {
      await completeInviteAndReward(db, id, 3);
    }
    const myInviterGrants = store.grants.filter((g) => g.userId === meId && g.role === 'inviter');
    const myInviteeGrants = store.grants.filter((g) => g.userId === meId && g.role === 'invitee');
    assert.equal(myInviteeGrants.length, 1, '被邀请人奖励 1 条');
    assert.equal(myInviterGrants.length, 3, '3 次邀请奖励全部发放，未被自己的被邀请人奖励挤占额度');
    for (const id of inviteIds) {
      assert.equal(store.invites.get(id)!.inviterRewarded, true);
      assert.equal(store.invites.get(id)!.inviterSkipReason, null);
    }
  });
});

test('场景15：两个并发打卡请求同时达成3天 → 只发一次奖', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  // 已有 2 个连续自然日的有效使用凭证（D-2、D-1），两个并发请求落在第 3 天
  addVerifiedSession(store, inviteeId, new Date(Date.now() - 2 * DAY_MS));
  addVerifiedSession(store, inviteeId, new Date(Date.now() - 1 * DAY_MS));
  await withStore(store, async (app) => {
    const [r1, r2] = await Promise.all([
      checkIn(app, store, inviteeId, new Date(Date.now() - 0.2 * DAY_MS), 'lg-x1'),
      checkIn(app, store, inviteeId, new Date(Date.now() - 0.1 * DAY_MS), 'lg-x2'),
    ]);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);

    assert.equal(store.grants.length, 2, '双方各一条流水，并发不重复');
    assert.equal(store.entitlements.length, 2, '双方各一条新权益，并发不重复');
    assert.equal(store.grants.filter((g) => g.userId === inviterId).length, 1, '邀请人只发一次');
    assert.equal(store.grants.filter((g) => g.userId === inviteeId).length, 1, '被邀请人只发一次');
    assert.equal(store.invites.get('inv-1')!.status, 'completed');
  });
});

test('场景18（并发·内存替身）：已有2次奖励时两个好友并发达标 → 只再发1次（新人不再发奖）', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 60 * DAY_MS) });

  // 本月已发放 2 次邀请人奖励（历史完成记录）
  for (let i = 1; i <= 2; i += 1) {
    const doneInvitee = 'user-done' + i;
    addUser(store, doneInvitee, { createdAt: new Date(Date.now() - 20 * DAY_MS) });
    const inv = addInvite(store, inviterId, doneInvitee, { boundAt: new Date(Date.now() - 8 * DAY_MS) });
    inv.status = 'completed';
    inv.rewardedAt = new Date();
    inv.inviterRewarded = true;
    await withStoreGrantSim(store, inv, doneInvitee);
  }
  assert.equal(store.grants.filter((g) => g.userId === inviterId && g.role === 'inviter').length, 2);

  // 两个不同好友，各自有待完成任务
  const friendA = 'user-c1';
  const friendB = 'user-c2';
  addUser(store, friendA);
  addUser(store, friendB);
  const invA = addInvite(store, inviterId, friendA, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  const invB = addInvite(store, inviterId, friendB, { boundAt: new Date(Date.now() - 4 * DAY_MS) });

  const fake = makePrisma(store);
  const db = fake as unknown as InviteTxClient;

  // 两个奖励事务并发执行（行锁使它们串行，模拟两个好友同时在第三个自然日打卡）
  const [resA, resB] = await Promise.all([
    completeInviteAndReward(db, invA.id, 3),
    completeInviteAndReward(db, invB.id, 3),
  ]);

  const inviterGrants = store.grants.filter((g) => g.userId === inviterId && g.role === 'inviter');
  assert.equal(inviterGrants.length, 3, '本月邀请人奖励恰好 3 次，不出现第 4 条');

  const thisRound = inviterGrants.filter((g) => g.relatedRecordId === invA.id || g.relatedRecordId === invB.id);
  assert.equal(thisRound.length, 1, '两个并发事务中只有一个拿到额度');

  // 两个新人都要拿到自己的 7 天：额度只约束邀请人，不能连坐新人
  for (const friendId of [friendA, friendB]) {
    const rows = store.entitlements.filter((e) => e.userId === friendId && e.source === 'invite');
    assert.equal(rows.length, 1, `新人 ${friendId} 应获得 7 天会员`);
  }

  // 一个发放成功、一个记录未发放原因
  const flags = [invA, invB].map((i) => store.invites.get(i.id)!.inviterRewarded).sort();
  assert.deepEqual(flags, [false, true]);
  const skipped = [invA, invB].map((i) => store.invites.get(i.id)!).find((i) => !i.inviterRewarded)!;
  assert.equal(skipped.inviterSkipReason, 'monthly_limit');
  assert.equal(skipped.status, 'completed', '任务本身仍算完成');

  // 新人各自一条 invitee 流水，role=invitee
  const newbieGrants = store.grants.filter((g) => g.userId === friendA || g.userId === friendB);
  assert.equal(newbieGrants.length, 2, '两位新人各一条流水');
  assert.deepEqual(newbieGrants.map((g) => g.role).sort(), ['invitee', 'invitee']);
  // 两条任务都有终态：一条 success，一条 skipped
  assert.deepEqual(
    store.tasks.map((t) => t.state).sort(),
    ['skipped', 'success'],
  );
  assert.ok(resA.rewarded || resB.rewarded, '至少一个事务返回发奖成功');
  assert.ok(!(resA.rewarded && resB.rewarded), '不能两个都发邀请人奖励');
});

test('场景18b：事务内先对邀请人行 FOR UPDATE 加锁，再统计当月额度', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 60 * DAY_MS) });
  addUser(store, 'user-y');
  const inv = addInvite(store, inviterId, 'user-y', { boundAt: new Date(Date.now() - 4 * DAY_MS) });

  const fake = makePrisma(store);
  const db = fake as unknown as InviteTxClient;
  await completeInviteAndReward(db, inv.id, 3);

  const order = (fake as unknown as { __lockOrder: string[] }).__lockOrder;
  const lockIdx = order.indexOf('lock:' + inviterId);
  const countIdx = order.indexOf('count:' + inviterId);
  assert.ok(lockIdx >= 0, '必须执行 SELECT ... FOR UPDATE 加锁');
  assert.ok(countIdx > lockIdx, `额度统计必须发生在加锁之后（实际顺序 ${order.join(' → ')}）`);
});

test('场景16：无登录身份不能创建邀请关系、不能查邀请信息', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(), inviteCode: 'AB12CD34' });
  await withStore(store, async (app) => {
    const info = await app.inject({ method: 'GET', url: '/api/public/invite/info' });
    assert.equal(info.statusCode, 401);
    const bind = await app.inject({
      method: 'POST',
      url: '/api/public/invite/bind',
      payload: { inviteCode: 'AB12CD34' },
    });
    assert.equal(bind.statusCode, 401);
    const progress = await app.inject({ method: 'GET', url: '/api/public/invite/progress' });
    assert.equal(progress.statusCode, 401);
    // 管理员令牌也不是用户身份
    const adminToken = await app.inject({
      method: 'GET',
      url: '/api/public/invite/info',
      headers: adminAuth(app),
    });
    assert.equal(adminToken.statusCode, 403);
    assert.equal(store.invites.size, 0);
  });
});

test('场景17：无效活动记录不增加邀请进度（校验失败/重复幂等都不计天）', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - DAY_MS) });
  await withStore(store, async (app) => {
    // 缺 activityTitle → 400，不写记录
    const bad = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    assert.equal(bad.statusCode, 400);

    // 首次打卡成功
    const ok = await checkIn(app, store, inviteeId, new Date(Date.now() - 3600 * 1000), 'lg-same');
    assert.equal(ok.statusCode, 200);

    // 同 legacyId 重复提交 → duplicated，不再累计
    const dup = await checkIn(app, store, inviteeId, new Date(Date.now() - 3600 * 1000), 'lg-same');
    assert.equal(dup.statusCode, 200);
    assert.equal(dup.json().duplicated, true);

    assert.equal(store.invites.get('inv-1')!.validDaysCount, 1);
  });
});

/* ---------------- 管理后台只读列表 ---------------- */

test('管理后台：邀请记录只读列表（含奖励状态与未发放原因）', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    // 完成一次
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'lg-' + i);
    }

    const noAuth = await app.inject({ method: 'GET', url: '/api/admin/invites' });
    assert.equal(noAuth.statusCode, 401);

    const ok = await app.inject({ method: 'GET', url: '/api/admin/invites', headers: adminAuth(app) });
    assert.equal(ok.statusCode, 200);
    const body = ok.json();
    assert.equal(body.total, 1);
    const row = body.items[0];
    assert.equal(row.inviterId, inviterId);
    assert.equal(row.inviteeId, inviteeId);
    assert.equal(row.validDaysCount, 3);
    assert.equal(row.status, 'completed');
    assert.equal(row.inviterRewarded, true);
    assert.ok(row.inviter);
    assert.ok(row.invitee);

    // 状态过滤
    const filtered = await app.inject({
      method: 'GET',
      url: '/api/admin/invites?status=pending',
      headers: adminAuth(app),
    });
    assert.equal(filtered.json().total, 0);
  });
});

/* ---------------- 工具函数 ---------------- */

test('工具：shanghaiDateKey 与 shanghaiMonthRange 按北京时间计算', async () => {
  // UTC 2026-11-12T16:30Z = 北京 11-13 00:30 → 自然日是 13 日
  assert.equal(shanghaiDateKey(new Date('2026-11-12T16:30:00.000Z')), '2026-11-13');
  // UTC 2026-10-31T16:30Z = 北京 11-01 00:30 → 属于 11 月
  const { start, end } = await Promise.resolve({
    start: new Date('2026-10-31T16:00:00.000Z'),
    end: new Date('2026-11-30T16:00:00.000Z'),
  });
  const range = (await import('../src/lib/invite.js')).shanghaiMonthRange(new Date('2026-11-12T08:00:00.000Z'));
  assert.equal(range.start.getTime(), start.getTime());
  assert.equal(range.end.getTime(), end.getTime());
});

/* ================= P1：活动参与凭证（防伪造游戏打卡） ================= */

test('P1-1：凭证只对真实存在且审核通过的活动签发，同活动复用未消费凭证', async () => {
  const store = createStore();
  addUser(store, inviteeId);
  await withStore(store, async (app) => {
    const missing = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-99' },
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().code, 'ACTIVITY_NOT_FOUND');

    const pending = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-02' },
    });
    assert.equal(pending.statusCode, 403);
    assert.equal(pending.json().code, 'ACTIVITY_NOT_AVAILABLE');
    assert.equal(store.sessions.length, 0, '未审核活动不签发凭证');

    const ok = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    assert.equal(ok.statusCode, 200);
    const body = ok.json();
    assert.ok(body.sessionId);
    assert.equal(body.minSeconds, 300, '最短停留取活动时长下限 5 分钟');
    assert.equal(body.reused, false);

    const again = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    assert.equal(again.json().sessionId, body.sessionId, '未消费凭证复用，避免堆积');
    assert.equal(again.json().reused, true);
    assert.equal(store.sessions.length, 1);
  });
});

test('P1-2：没有凭证的打卡可以写入足迹，但不算有效使用、不推进邀请进度', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - DAY_MS) });
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01', activityTitle: '我自己编的标题' },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().verified, false, '无凭证的记录不算有效游戏使用');
    assert.equal(store.records.length, 1, '足迹仍正常记录');
    assert.equal(store.invites.get('inv-1')!.validDaysCount, 0, '邀请进度不变');
  });
});

test('P1-3：带凭证且停留达到活动下限 → verified，标题与时长由服务端决定', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - DAY_MS) });
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    const sessionId = created.json().sessionId as string;

    // 模拟真实游玩 6 分钟（服务端时钟为准，客户端改不了 startedAt）
    const session = store.sessions.find((s) => s.id === sessionId)!;
    session.startedAt = new Date(Date.now() - 6 * 60 * 1000);

    const r = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: {
        activityTitle: '伪造标题',
        durationMinutes: 1,
        sessionId,
      },
    });
    assert.equal(r.statusCode, 200);
    const body = r.json();
    assert.equal(body.verified, true);
    assert.equal(body.record.activityTitle, '测试活动', '标题取库内真实活动标题');
    assert.equal(body.record.activityId, 'act-01', '活动以凭证为准');
    assert.equal(body.record.durationMinutes, 6, '时长由凭证推算，不采信客户端');
    assert.equal(store.invites.get('inv-1')!.validDaysCount, 1, '计入 1 个有效自然日');
  });
});

test('P1-4：停留不足活动下限 → 记录可写入但 verified=false', async () => {
  const store = createStore();
  addUser(store, inviteeId);
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    const sessionId = created.json().sessionId as string;
    // 只停留 10 秒
    store.sessions.find((s) => s.id === sessionId)!.startedAt = new Date(Date.now() - 10 * 1000);

    const r = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityTitle: '测试活动', sessionId },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().verified, false);
    assert.equal(store.sessions[0]!.verified, false);
  });
});

test('P1-5：伪造/他人凭证被拒绝', async () => {
  const store = createStore();
  addUser(store, inviteeId);
  addUser(store, 'user-other');
  await withStore(store, async (app) => {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityTitle: '测试活动', sessionId: 'pms_not_exist' },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().code, 'SESSION_INVALID');

    const created = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    const sessionId = created.json().sessionId as string;

    const cross = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, 'user-other'),
      payload: { activityTitle: '测试活动', sessionId },
    });
    assert.equal(cross.statusCode, 403);
    assert.equal(cross.json().code, 'SESSION_FORBIDDEN');
    assert.equal(store.records.length, 0, '他人凭证不能写记录');
  });
});

test('P1-6：同一凭证重复提交只产生一条记录（单次消费）', async () => {
  const store = createStore();
  addUser(store, inviteeId);
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/activity-sessions',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01' },
    });
    const sessionId = created.json().sessionId as string;
    store.sessions.find((s) => s.id === sessionId)!.startedAt = new Date(Date.now() - 6 * 60 * 1000);

    const first = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityTitle: '测试活动', sessionId },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().duplicated, false);

    const second = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityTitle: '测试活动', sessionId },
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().duplicated, true);
    assert.equal(store.records.length, 1, '一条凭证只能写一条记录');
  });
});

test('P1-7：请求体里的 userId 无法改变记录归属（AJV 剥离 + 只认 JWT）', async () => {
  const store = createStore();
  addUser(store, inviteeId);
  addUser(store, 'user-victim');
  await withStore(store, async (app) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/public/records',
      headers: auth(app, inviteeId),
      payload: { activityId: 'act-01', activityTitle: '测试活动', userId: 'user-victim' },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(store.records[0]!.userId, inviteeId, '归属只由 JWT 决定');
  });
});

/* ================= P4：连续 3 个自然日 ================= */

test('P4-1：第1、2、4天有效 → 连续中断，不完成任务', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    await checkIn(app, store, inviteeId, new Date(Date.now() - 3 * DAY_MS), 'p4-1-a');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 2 * DAY_MS), 'p4-1-b');
    await checkIn(app, store, inviteeId, new Date(Date.now() - 0 * DAY_MS), 'p4-1-c');

    const invite = store.invites.get('inv-1')!;
    assert.equal(invite.status, 'pending', '断档后未完成');
    assert.equal(invite.validDaysCount, 1, '连续天数从中断后的新一天重新算');
    assert.equal(store.grants.length, 0);
  });
});

test('P4-2：第1、3、4、5天有效 → 第5天（连续3天）达标', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 6 * DAY_MS) });
  await withStore(store, async (app) => {
    for (const offset of [4, 2, 1]) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - offset * DAY_MS), 'p4-2-' + offset);
      assert.equal(store.invites.get('inv-1')!.status, 'pending', `第 ${5 - offset} 天仍未达标`);
    }
    await checkIn(app, store, inviteeId, new Date(), 'p4-2-0');
    const invite = store.invites.get('inv-1')!;
    assert.equal(invite.status, 'completed', '连续第 3 天达标');
    assert.equal(invite.validDaysCount, 3);
    assert.equal(store.grants.length, 2, '达标后双方各一条流水');
    assert.equal(store.grants.filter((g) => g.userId === inviterId).length, 1);
    assert.equal(store.grants.filter((g) => g.userId === inviteeId).length, 1);
  });
});

test('P4-3：consecutiveDayStreak 纯函数（连续/断档/同日去重）', async () => {
  assert.equal(consecutiveDayStreak([]), 0);
  assert.equal(consecutiveDayStreak(['2026-11-01']), 1);
  assert.equal(consecutiveDayStreak(['2026-11-01', '2026-11-02', '2026-11-03']), 3);
  assert.equal(consecutiveDayStreak(['2026-11-01', '2026-11-02', '2026-11-04']), 1);
  assert.equal(consecutiveDayStreak(['2026-11-01', '2026-11-03', '2026-11-04', '2026-11-05']), 3);
  // 同一自然日多条只算 1 天
  assert.equal(consecutiveDayStreak(['2026-11-01', '2026-11-01', '2026-11-02']), 2);
});

/* ================= P6：发奖失败补偿 ================= */

test('P6-1：发奖失败不会静默丢失——任务进入 failed，可追踪失败原因', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app) => {
    store.failGrants = 1; // 模拟发奖事务失败一次

    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'p6-' + i);
    }

    const invite = store.invites.get('inv-1')!;
    assert.equal(invite.status, 'completed', '任务完成状态已提交');
    assert.equal(invite.inviterRewarded, false);
    assert.equal(store.entitlements.length, 0, '会员尚未发放');
    assert.equal(store.grants.length, 0);

    const task = store.tasks[0]!;
    assert.equal(task.state, 'failed');
    assert.equal(task.attempts, 1);
    assert.ok(task.lastError && task.lastError.includes('模拟发奖事务失败'));
    assert.ok(task.nextRetryAt, '设置了下一次重试时间');
  });
});

test('P6-2：服务恢复后补偿重试成功，重复执行不重复发奖', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app, db) => {
    store.failGrants = 1;
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'p6b-' + i);
    }
    assert.equal(store.tasks[0]!.state, 'failed');

    // 退避到期后补偿
    const later = new Date(Date.now() + rewardRetryDelayMs(1) + 1000);
    const first = await retryPendingInviteRewards(db, { now: later });
    assert.equal(first.rewarded, 1);
    assert.equal(store.entitlements.length, 2, '补发成功：双方各 7 天');
    assert.equal(store.grants.length, 2);
    assert.equal(store.grants.filter((g) => g.userId === inviterId).length, 1);
    assert.equal(store.grants.filter((g) => g.userId === inviteeId).length, 1);
    assert.equal(store.invites.get('inv-1')!.inviterRewarded, true);
    assert.equal(store.tasks[0]!.state, 'success');
    assert.equal(store.tasks[0]!.attempts, 2);

    // 再跑一次：任务已终态，不会被重复领取
    const again = await retryPendingInviteRewards(db, { now: new Date(later.getTime() + 3600 * 1000) });
    assert.equal(again.processed, 0);
    assert.equal(store.entitlements.length, 2, '权益不重复增加');
    assert.equal(store.grants.length, 2, '流水不重复');
  });
});

test('P6-3：两个补偿任务并发执行不会重复发奖', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (app, db) => {
    store.failGrants = 1;
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'p6c-' + i);
    }

    const later = new Date(Date.now() + rewardRetryDelayMs(1) + 1000);
    await Promise.all([
      retryPendingInviteRewards(db, { now: later }),
      retryPendingInviteRewards(db, { now: later }),
    ]);

    assert.equal(store.entitlements.length, 2, '并发补偿双方各发一次');
    assert.equal(store.grants.length, 2);
    assert.equal(store.tasks[0]!.state, 'success');
  });
});

test('P6-4：直接重试已成功的任务不会重复加天数（流水唯一约束兜底）', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  const inv = addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  await withStore(store, async (_app, db) => {
    await completeInviteAndReward(db, 'inv-1', 3);
    assert.equal(store.grants.length, 2);
    const firstExpire = (store.entitlements[0]!.expiresAt as Date).getTime();

    const again = await grantInviteReward(db, 'inv-1', inviterId);
    assert.equal(again.rewarded, true, '已有流水视为已发放');
    assert.equal(again.inviteeRewarded, true, '被邀请人同样视为已发放');
    assert.equal(store.grants.length, 2, '不新增流水');
    assert.equal(store.entitlements.length, 2, '不新增权益');
    assert.equal((store.entitlements[0]!.expiresAt as Date).getTime(), firstExpire);
    void inv;
  });
});

/* ================================================================
 * 2026-11-16 补齐「双方各得 7 天」后的端到端验收
 * ================================================================ */

test('双方奖励闭环：绑定 → 第1/2/3天打卡 → 双方各得 7 天 → 进度与流水可查', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });

  await withStore(store, async (app) => {
    // 第 1 天
    await checkIn(app, store, inviteeId, new Date(Date.now() - 3 * DAY_MS), 'e2e-d1');

    // 第 2 天：仍未达标
    await checkIn(app, store, inviteeId, new Date(Date.now() - 2 * DAY_MS), 'e2e-d2');
    assert.equal(store.invites.get('inv-1')!.status, 'pending', '第 2 天不完成');
    assert.equal(store.grants.length, 0, '未达标不发奖');

    // 第 3 天：达标，双方各得
    await checkIn(app, store, inviteeId, new Date(Date.now() - 1 * DAY_MS), 'e2e-d3');
    assert.equal(store.invites.get('inv-1')!.status, 'completed');
    assert.equal(store.grants.length, 2, '双方各一条流水');
    assert.equal(store.entitlements.filter((e) => e.source === 'invite').length, 2, '双方各一条权益');

    for (const uid of [inviterId, inviteeId]) {
      const rows = store.entitlements.filter((e) => e.userId === uid && e.source === 'invite');
      assert.equal(rows.length, 1, `${uid} 应得 7 天`);
      assert.equal(
        (rows[0]!.expiresAt as Date).getTime() - (rows[0]!.startsAt as Date).getTime(),
        7 * DAY_MS,
      );
    }
  });
});

test('管理后台：邀请记录可按邀请人/被邀请人/时间/异常筛选', async () => {
  const store = createStore();
  const otherInviter = 'user-other';
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, otherInviter, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addUser(store, 'user-x');

  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  // 另一条：已过期（异常）
  const expired = addInvite(store, inviterId, 'user-x', { boundAt: new Date(Date.now() - 10 * DAY_MS) });
  expired.status = 'expired';
  // 第三条：别的邀请人的记录
  addInvite(store, otherInviter, 'user-y', { boundAt: new Date(Date.now() - 2 * DAY_MS) });

  await withStore(store, async (app) => {
    const all = await app.inject({ method: 'GET', url: '/api/admin/invites', headers: adminAuth(app) });
    assert.equal(all.json().total, 3);

    const byInviter = await app.inject({
      method: 'GET',
      url: `/api/admin/invites?inviterId=${otherInviter}`,
      headers: adminAuth(app),
    });
    assert.equal(byInviter.json().total, 1);

    const byInvitee = await app.inject({
      method: 'GET',
      url: `/api/admin/invites?inviteeId=${inviteeId}`,
      headers: adminAuth(app),
    });
    assert.equal(byInvitee.json().total, 1);
    assert.equal(byInvitee.json().items[0].inviteeId, inviteeId);

    const anomaly = await app.inject({
      method: 'GET',
      url: '/api/admin/invites?anomaly=true',
      headers: adminAuth(app),
    });
    assert.equal(anomaly.json().total, 1, '只返回过期那条');
    assert.equal(anomaly.json().items[0].status, 'expired');

    // 时间筛选：绑定时间在最近 5 天内 → 2 条（4 天前、2 天前），10 天前那条被排除
    const from = new Date(Date.now() - 5 * DAY_MS).toISOString().slice(0, 10);
    const byDate = await app.inject({
      method: 'GET',
      url: `/api/admin/invites?dateFrom=${from}`,
      headers: adminAuth(app),
    });
    assert.equal(byDate.json().total, 2);
  });
});

test('管理后台：奖励流水可查（双方各一条，role 可区分，可按邀请记录过滤）', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 30 * DAY_MS) });
  addUser(store, inviteeId);
  addInvite(store, inviterId, inviteeId, { boundAt: new Date(Date.now() - 4 * DAY_MS) });

  await withStore(store, async (app, db) => {
    for (let i = 3; i >= 1; i -= 1) {
      await checkIn(app, store, inviteeId, new Date(Date.now() - i * DAY_MS + 3600 * 1000), 'rw-' + i);
    }
    void db;

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/invites/rewards',
      headers: adminAuth(app),
    });
    assert.equal(list.statusCode, 200);
    const body = list.json();
    assert.equal(body.total, 2, '双方各一条流水');
    const roles = body.items.map((i: { role: string }) => i.role).sort();
    assert.deepEqual(roles, ['invitee', 'inviter']);
    for (const item of body.items) {
      assert.equal(item.days, 7);
      assert.equal(item.relatedRecordId, 'inv-1');
      assert.ok(item.afterExpireAt);
    }

    // 按邀请记录过滤
    const byRecord = await app.inject({
      method: 'GET',
      url: '/api/admin/invites/rewards?relatedRecordId=inv-1',
      headers: adminAuth(app),
    });
    assert.equal(byRecord.json().total, 2);

    // 按角色过滤
    const byRole = await app.inject({
      method: 'GET',
      url: '/api/admin/invites/rewards?role=invitee',
      headers: adminAuth(app),
    });
    assert.equal(byRole.json().total, 1);
    assert.equal(byRole.json().items[0].userId, inviteeId);

    // 未登录不可读
    const noAuth = await app.inject({ method: 'GET', url: '/api/admin/invites/rewards' });
    assert.equal(noAuth.statusCode, 401);
  });
});

test('月度额度只约束邀请人：第 4 位好友达标时邀请人不发、新人照发', async () => {
  const store = createStore();
  addUser(store, inviterId, { createdAt: new Date(Date.now() - 90 * DAY_MS) });

  // 本月已发 3 次邀请人奖励
  for (let i = 1; i <= 3; i += 1) {
    const doneInvitee = 'user-limit' + i;
    addUser(store, doneInvitee, { createdAt: new Date(Date.now() - 20 * DAY_MS) });
    const inv = addInvite(store, inviterId, doneInvitee, { boundAt: new Date(Date.now() - 8 * DAY_MS) });
    inv.status = 'completed';
    inv.rewardedAt = new Date();
    inv.inviterRewarded = true;
    await withStoreGrantSim(store, inv, doneInvitee);
  }

  const friend = 'user-limit-4';
  addUser(store, friend);
  const inv4 = addInvite(store, inviterId, friend, { boundAt: new Date(Date.now() - 4 * DAY_MS) });
  void inv4;

  const fake = makePrisma(store);
  const db = fake as unknown as InviteTxClient;
  const outcome = await completeInviteAndReward(db, 'inv-4', 3);

  assert.equal(outcome.rewarded, false, '邀请人额度已满');
  assert.equal(outcome.skipReason, 'monthly_limit');
  assert.equal(outcome.inviteeRewarded, true, '新人照发');
  assert.equal(store.invites.get('inv-4')!.inviterRewarded, false);
  assert.equal(store.invites.get('inv-4')!.inviterSkipReason, 'monthly_limit');

  const friendGrant = store.grants.filter((g) => g.userId === friend);
  assert.equal(friendGrant.length, 1);
  assert.equal(friendGrant[0]!.role, 'invitee');
  assert.equal(store.grants.filter((g) => g.userId === inviterId && g.relatedRecordId === 'inv-4').length, 0);
});
