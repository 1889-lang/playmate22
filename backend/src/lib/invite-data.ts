/**
 * 邀请/活动凭证的数据访问层（P1 + P6 新增的两张表）
 * * 为什么单独一层：本地 Prisma Client 无法重新生成（安全中心禁止删除
 * node_modules/.prisma/client 下的产物），生成物里没有 activity_sessions /
 * invite_reward_tasks 的委托。这里用原生 SQL 访问，不依赖生成类型：
 *   - 生产：createPrismaInviteOps(tx 或 prisma) 直接下发 SQL
 *   - 测试：setInviteOpsFactoryForTest 注入内存实现（见 tests/invite.test.ts）
 *
 * 事务一致性：所有方法都在传入的 client 上执行。发奖链路里传的是事务句柄 tx，
 * 因此凭证消费、任务入队与邀请记录状态变更处于同一个数据库事务。
 */

import { Prisma } from '@prisma/client';

/** 原生 SQL 执行能力（PrismaClient 与交互式事务句柄都满足） */
export interface RawSqlClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

export interface ActivitySessionRow {
  id: string;
  userId: string;
  activityId: string;
  startedAt: Date;
  expiresAt: Date;
  minSeconds: number;
  consumedAt: Date | null;
  verified: boolean;
  elapsedSeconds: number | null;
  recordId: string | null;
}

export interface NewActivitySession {
  id: string;
  userId: string;
  activityId: string;
  startedAt: Date;
  expiresAt: Date;
  minSeconds: number;
}

export type InviteRewardState = 'pending' | 'success' | 'skipped' | 'failed';

export interface InviteRewardTaskRow {
  id: string;
  inviteRecordId: string;
  inviterId: string;
  state: InviteRewardState;
  attempts: number;
  lastError: string | null;
  nextRetryAt: Date | null;
}

export interface InviteOps {
  session: {
    create(row: NewActivitySession): Promise<void>;
    /** 该用户在该活动下仍然可用（未消费、未过期）的凭证 */
    findOpen(userId: string, activityId: string, now: Date): Promise<ActivitySessionRow | null>;
    findById(id: string): Promise<ActivitySessionRow | null>;
    /** 单次消费：只有未消费的凭证能被占用，返回 false 表示已被别的请求用掉 */
    consume(
      id: string,
      data: { consumedAt: Date; verified: boolean; elapsedSeconds: number; recordId: string | null },
    ): Promise<boolean>;
    /** 指定区间内「已验证」凭证对应的北京自然日（YYYY-MM-DD，升序去重） */
    listVerifiedDays(userId: string, from: Date, to: Date): Promise<string[]>;
  };
  rewardTask: {
    /** 幂等入队：同一邀请记录只保留一个任务，已存在则不改变其状态 */
    enqueue(inviteRecordId: string, inviterId: string, now: Date): Promise<void>;
    listDue(now: Date, limit: number): Promise<InviteRewardTaskRow[]>;
    /**
     * 原子领取一个到期任务：把 next_retry_at 推到 leaseUntil，只有 affectedRows=1 的调用方
     * 能继续发奖。多实例/多进程同时补偿时不会重复执行同一条任务。
     */
    claim(id: string, now: Date, leaseUntil: Date): Promise<boolean>;
    listByInviter(inviterId: string): Promise<InviteRewardTaskRow[]>;
    listByInviteRecords(inviteRecordIds: string[]): Promise<InviteRewardTaskRow[]>;
    mark(
      id: string,
      data: { state: InviteRewardState; attempts: number; lastError: string | null; nextRetryAt: Date | null },
    ): Promise<void>;
    countPending(): Promise<number>;
  };
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** MySQL BOOLEAN/TINYINT(1) 在原生查询里可能回来 0/1，统一归一化 */
function toBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  return Number(value) === 1;
}

interface RawSessionRow {
  id: string;
  user_id: string;
  activity_id: string;
  started_at: unknown;
  expires_at: unknown;
  min_seconds: number | bigint;
  consumed_at: unknown;
  verified: unknown;
  elapsed_seconds: number | bigint | null;
  record_id: string | null;
}

function mapSession(row: RawSessionRow): ActivitySessionRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    activityId: String(row.activity_id),
    startedAt: toDate(row.started_at) as Date,
    expiresAt: toDate(row.expires_at) as Date,
    minSeconds: Number(row.min_seconds),
    consumedAt: toDate(row.consumed_at),
    verified: toBool(row.verified),
    elapsedSeconds: row.elapsed_seconds === null || row.elapsed_seconds === undefined ? null : Number(row.elapsed_seconds),
    recordId: row.record_id ? String(row.record_id) : null,
  };
}

interface RawTaskRow {
  id: string;
  invite_record_id: string;
  inviter_id: string;
  state: string;
  attempts: number | bigint;
  last_error: string | null;
  next_retry_at: unknown;
}

function mapTask(row: RawTaskRow): InviteRewardTaskRow {
  return {
    id: String(row.id),
    inviteRecordId: String(row.invite_record_id),
    inviterId: String(row.inviter_id),
    state: String(row.state) as InviteRewardState,
    attempts: Number(row.attempts),
    lastError: row.last_error ? String(row.last_error) : null,
    nextRetryAt: toDate(row.next_retry_at),
  };
}

/** 生产实现：全部走原生 SQL，绑定在传入的 client（事务内则为 tx）上 */
export function createPrismaInviteOps(base: RawSqlClient): InviteOps {
  return {
    session: {
      async create(row) {
        await base.$executeRaw`
          INSERT INTO activity_sessions
            (id, user_id, activity_id, started_at, expires_at, min_seconds, verified, created_at)
          VALUES
            (${row.id}, ${row.userId}, ${row.activityId}, ${row.startedAt}, ${row.expiresAt}, ${row.minSeconds}, false, NOW(3))
        `;
      },

      async findOpen(userId, activityId, now) {
        const rows = await base.$queryRaw<RawSessionRow[]>`
          SELECT id, user_id, activity_id, started_at, expires_at, min_seconds,
                 consumed_at, verified, elapsed_seconds, record_id
          FROM activity_sessions
          WHERE user_id = ${userId} AND activity_id = ${activityId}
            AND consumed_at IS NULL AND expires_at > ${now}
          ORDER BY started_at DESC
          LIMIT 1
        `;
        const row = rows[0];
        return row ? mapSession(row) : null;
      },

      async findById(id) {
        const rows = await base.$queryRaw<RawSessionRow[]>`
          SELECT id, user_id, activity_id, started_at, expires_at, min_seconds,
                 consumed_at, verified, elapsed_seconds, record_id
          FROM activity_sessions
          WHERE id = ${id}
          LIMIT 1
        `;
        const row = rows[0];
        return row ? mapSession(row) : null;
      },

      async consume(id, data) {
        // 条件更新保证「一条凭证只能消费一次」：并发时只有一个请求能拿到 affectedRows=1
        const affected = await base.$executeRaw`
          UPDATE activity_sessions
          SET consumed_at = ${data.consumedAt},
              verified = ${data.verified},
              elapsed_seconds = ${data.elapsedSeconds},
              record_id = ${data.recordId}
          WHERE id = ${id} AND consumed_at IS NULL
        `;
        return affected === 1;
      },

      async listVerifiedDays(userId, from, to) {
        const rows = await base.$queryRaw<Array<{ day: string }>>`
          SELECT DATE_FORMAT(DATE_ADD(started_at, INTERVAL 8 HOUR), '%Y-%m-%d') AS day
          FROM activity_sessions
          WHERE user_id = ${userId}
            AND verified = true
            AND started_at >= ${from}
            AND started_at <= ${to}
          GROUP BY day
          ORDER BY day ASC
        `;
        return rows.map((r) => String(r.day));
      },
    },

    rewardTask: {
      async enqueue(inviteRecordId, inviterId, now) {
        // 唯一索引 (invite_record_id) + ON DUPLICATE KEY UPDATE 自赋值：重复入队不改状态
        await base.$executeRaw`
          INSERT INTO invite_reward_tasks
            (id, invite_record_id, inviter_id, state, attempts, created_at, updated_at)
          VALUES
            (${`irt_${inviteRecordId}`}, ${inviteRecordId}, ${inviterId}, 'pending', 0, ${now}, ${now})
          ON DUPLICATE KEY UPDATE invite_record_id = invite_record_id
        `;
      },

      async listDue(now, limit) {
        const rows = await base.$queryRaw<RawTaskRow[]>`
          SELECT id, invite_record_id, inviter_id, state, attempts, last_error, next_retry_at
          FROM invite_reward_tasks
          WHERE state IN ('pending', 'failed')
            AND (next_retry_at IS NULL OR next_retry_at <= ${now})
          ORDER BY created_at ASC
          LIMIT ${limit}
        `;
        return rows.map(mapTask);
      },

      async claim(id, now, leaseUntil) {
        const affected = await base.$executeRaw`
          UPDATE invite_reward_tasks
          SET next_retry_at = ${leaseUntil}, updated_at = NOW(3)
          WHERE id = ${id}
            AND state IN ('pending', 'failed')
            AND (next_retry_at IS NULL OR next_retry_at <= ${now})
        `;
        return affected === 1;
      },

      async listByInviter(inviterId) {
        const rows = await base.$queryRaw<RawTaskRow[]>`
          SELECT id, invite_record_id, inviter_id, state, attempts, last_error, next_retry_at
          FROM invite_reward_tasks
          WHERE inviter_id = ${inviterId}
        `;
        return rows.map(mapTask);
      },

      async listByInviteRecords(inviteRecordIds) {
        if (inviteRecordIds.length === 0) return [];
        const rows = await base.$queryRaw<RawTaskRow[]>`
          SELECT id, invite_record_id, inviter_id, state, attempts, last_error, next_retry_at
          FROM invite_reward_tasks
          WHERE invite_record_id IN (${Prisma.join(inviteRecordIds)})
        `;
        return rows.map(mapTask);
      },

      async mark(id, data) {
        await base.$executeRaw`
          UPDATE invite_reward_tasks
          SET state = ${data.state},
              attempts = ${data.attempts},
              last_error = ${data.lastError},
              next_retry_at = ${data.nextRetryAt},
              updated_at = NOW(3)
          WHERE id = ${id}
        `;
      },

      async countPending() {
        const rows = await base.$queryRaw<Array<{ n: number | bigint }>>`
          SELECT COUNT(*) AS n FROM invite_reward_tasks WHERE state IN ('pending', 'failed')
        `;
        const row = rows[0];
        return row ? Number(row.n) : 0;
      },
    },
  };
}

/** 测试注入点：默认走 Prisma 原生 SQL，测试可替换为内存实现 */
let opsFactory: (base: RawSqlClient) => InviteOps = createPrismaInviteOps;

export function setInviteOpsFactoryForTest(factory: ((base: RawSqlClient) => InviteOps) | null): void {
  opsFactory = factory ?? createPrismaInviteOps;
}

export function getInviteOps(base: RawSqlClient): InviteOps {
  return opsFactory(base);
}
