/**
 * 会员管理数据访问层（后台只读查询）
 *
 * 与 invite-data / payment-data / redeem-data 同构：本地 Prisma Client 无法重新生成，
 * 这里全部走原生 SQL，不依赖生成类型：
 *   - 生产：createPrismaMemberOps(prisma) 直接下发 SQL
 *   - 测试：setMemberOpsFactoryForTest 注入内存实现（见 tests/admin-members.test.ts）
 *
 * 口径说明（只读，不修改任何规则）：
 *   - 会员状态以 user_entitlements(type='membership') 为准，取每用户 expires_at 最新的一条；
 *     status='active' 且 expires_at > now 判定为「有效会员」
 *   - 会员来源取该条权益的 source（payment / redeem / invite / admin / purchase）
 *   - 会员权益记录 = vip_grant_logs 发放流水（每次发放一条，可追溯）
 */

import { Prisma } from '@prisma/client';

/** 原生 SQL 执行能力（PrismaClient 与交互式事务句柄都满足） */
export interface RawMemberClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

export type MemberStatusFilter = 'active' | 'expired' | 'none';

export interface MemberListRow {
  userId: string;
  openId: string;
  userStatus: string;
  createdAt: Date;
  /** 当前（按到期时间最新）会员权益；从未有过会员则为 null */
  membershipStartsAt: Date | null;
  membershipExpiresAt: Date | null;
  membershipSource: string | null;
  membershipEntitlementStatus: string | null;
  /** 是否有效会员：最新权益 active 且未过期 */
  isActiveMember: boolean;
  grantCount: number;
  totalGrantDays: number;
  lastGrantAt: Date | null;
}

export interface MemberListFilter {
  keyword?: string;
  memberStatus?: MemberStatusFilter;
  skip: number;
  take: number;
  /** 由路由传入当前时间，避免 SQL 内时钟歧义 */
  now: Date;
}

export interface MemberEntitlementRow {
  id: string;
  type: string;
  themeId: string | null;
  source: string;
  status: string;
  startsAt: Date;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface MemberGrantRow {
  id: string;
  source: string;
  role: string | null;
  relatedRecordId: string;
  days: number;
  beforeExpireAt: Date | null;
  afterExpireAt: Date;
  createdAt: Date;
}

export interface MemberDetail {
  user: { id: string; openId: string; status: string; createdAt: Date };
  entitlements: MemberEntitlementRow[];
  grants: MemberGrantRow[];
}

export interface MemberOps {
  listMembers(filter: MemberListFilter): Promise<{ rows: MemberListRow[]; total: number }>;
  getMemberDetail(userId: string): Promise<MemberDetail | null>;
}

interface RawMemberListRow {
  user_id: string;
  open_id: string;
  user_status: string;
  created_at: unknown;
  m_starts_at: unknown;
  m_expires_at: unknown;
  m_source: string | null;
  m_status: string | null;
  grant_count: number | bigint | null;
  total_days: number | bigint | null;
  last_grant_at: unknown;
}

interface RawEntitlementRow {
  id: string;
  type: string;
  theme_id: string | null;
  source: string;
  status: string;
  starts_at: unknown;
  expires_at: unknown;
  created_at: unknown;
}

interface RawGrantRow {
  id: string;
  source: string;
  role: string | null;
  related_record_id: string;
  days: number | bigint;
  before_expire_at: unknown;
  after_expire_at: unknown;
  created_at: unknown;
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  const parsed = Number(String(v));
  return Number.isFinite(parsed) ? parsed : 0;
}

function toStr(v: unknown, fallback = ''): string {
  return v === null || v === undefined ? fallback : String(v);
}

export function createPrismaMemberOps(base: RawMemberClient): MemberOps {
  return {
    async listMembers(filter) {
      const conditions: Prisma.Sql[] = [];
      if (filter.keyword) {
        conditions.push(Prisma.sql`(u.id = ${filter.keyword} OR u.open_id LIKE ${`%${filter.keyword}%`})`);
      }
      if (filter.memberStatus === 'active') {
        conditions.push(
          Prisma.sql`m.expires_at IS NOT NULL AND m.status = 'active' AND m.expires_at > ${filter.now}`,
        );
      } else if (filter.memberStatus === 'expired') {
        conditions.push(
          Prisma.sql`m.expires_at IS NOT NULL AND NOT (m.status = 'active' AND m.expires_at > ${filter.now})`,
        );
      } else if (filter.memberStatus === 'none') {
        conditions.push(Prisma.sql`m.expires_at IS NULL`);
      }
      const where =
        conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

      const rows = await base.$queryRaw<RawMemberListRow[]>`
        SELECT
          u.id AS user_id, u.open_id, u.status AS user_status, u.created_at,
          m.starts_at AS m_starts_at, m.expires_at AS m_expires_at,
          m.source AS m_source, m.status AS m_status,
          g.grant_count, g.total_days, g.last_grant_at
        FROM users u
        LEFT JOIN (
          SELECT user_id, starts_at, expires_at, source, status
          FROM (
            SELECT e.user_id, e.starts_at, e.expires_at, e.source, e.status,
                   ROW_NUMBER() OVER (PARTITION BY e.user_id ORDER BY e.expires_at DESC, e.created_at DESC) AS rn
            FROM user_entitlements e
            WHERE e.type = 'membership'
          ) ranked
          WHERE ranked.rn = 1
        ) m ON m.user_id = u.id
        LEFT JOIN (
          SELECT user_id, COUNT(*) AS grant_count, SUM(days) AS total_days, MAX(created_at) AS last_grant_at
          FROM vip_grant_logs
          GROUP BY user_id
        ) g ON g.user_id = u.id
        ${where}
        ORDER BY u.created_at DESC, u.id ASC
        LIMIT ${filter.take} OFFSET ${filter.skip}
      `;
      const counts = await base.$queryRaw<Array<{ n: number | bigint }>>`
        SELECT COUNT(*) AS n
        FROM users u
        LEFT JOIN (
          SELECT user_id, starts_at, expires_at, source, status
          FROM (
            SELECT e.user_id, e.starts_at, e.expires_at, e.source, e.status,
                   ROW_NUMBER() OVER (PARTITION BY e.user_id ORDER BY e.expires_at DESC, e.created_at DESC) AS rn
            FROM user_entitlements e
            WHERE e.type = 'membership'
          ) ranked
          WHERE ranked.rn = 1
        ) m ON m.user_id = u.id
        ${where}
      `;

      return {
        rows: rows.map((row) => {
          const expiresAt = toDate(row.m_expires_at);
          const entStatus = row.m_status === null ? null : String(row.m_status);
          return {
            userId: String(row.user_id),
            openId: String(row.open_id),
            userStatus: String(row.user_status),
            createdAt: toDate(row.created_at) ?? new Date(0),
            membershipStartsAt: toDate(row.m_starts_at),
            membershipExpiresAt: expiresAt,
            membershipSource: row.m_source === null ? null : String(row.m_source),
            membershipEntitlementStatus: entStatus,
            isActiveMember:
              entStatus === 'active' && expiresAt !== null && expiresAt.getTime() > filter.now.getTime(),
            grantCount: toNum(row.grant_count),
            totalGrantDays: toNum(row.total_days),
            lastGrantAt: toDate(row.last_grant_at),
          };
        }),
        total: counts[0] ? toNum(counts[0].n) : 0,
      };
    },

    async getMemberDetail(userId) {
      const users = await base.$queryRaw<Array<Record<string, unknown>>>`
        SELECT id, open_id, status, created_at FROM users WHERE id = ${userId} LIMIT 1
      `;
      const user = users[0];
      if (!user) return null;

      const entitlements = await base.$queryRaw<RawEntitlementRow[]>`
        SELECT id, type, theme_id, source, status, starts_at, expires_at, created_at
        FROM user_entitlements
        WHERE user_id = ${userId}
        ORDER BY created_at DESC, id DESC
        LIMIT 200
      `;
      const grants = await base.$queryRaw<RawGrantRow[]>`
        SELECT id, source, role, related_record_id, days, before_expire_at, after_expire_at, created_at
        FROM vip_grant_logs
        WHERE user_id = ${userId}
        ORDER BY created_at DESC, id DESC
        LIMIT 200
      `;

      return {
        user: {
          id: String(user.id),
          openId: String(user.open_id),
          status: String(user.status),
          createdAt: toDate(user.created_at) ?? new Date(0),
        },
        entitlements: entitlements.map((row) => ({
          id: String(row.id),
          type: String(row.type),
          themeId: row.theme_id === null ? null : String(row.theme_id),
          source: String(row.source),
          status: String(row.status),
          startsAt: toDate(row.starts_at) ?? new Date(0),
          expiresAt: toDate(row.expires_at),
          createdAt: toDate(row.created_at) ?? new Date(0),
        })),
        grants: grants.map((row) => ({
          id: String(row.id),
          source: String(row.source),
          role: row.role === null ? null : String(row.role),
          relatedRecordId: String(row.related_record_id),
          days: toNum(row.days),
          beforeExpireAt: toDate(row.before_expire_at),
          afterExpireAt: toDate(row.after_expire_at) ?? new Date(0),
          createdAt: toDate(row.created_at) ?? new Date(0),
        })),
      };
    },
  };
}

/** 测试注入点：默认走 Prisma 原生 SQL，测试可替换为内存实现 */
let opsFactory: (base: RawMemberClient) => MemberOps = createPrismaMemberOps;

export function setMemberOpsFactoryForTest(
  factory: ((base: RawMemberClient) => MemberOps) | null,
): void {
  opsFactory = factory ?? createPrismaMemberOps;
}

export function getMemberOps(base: RawMemberClient): MemberOps {
  return opsFactory(base);
}
