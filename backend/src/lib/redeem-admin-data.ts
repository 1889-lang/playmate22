/**
 * 兑换码管理端扩展数据访问层（批次汇总 / 核销记录）
 *
 * 与 redeem-data.ts 分层的原因：不修改既有兑换码数据面（降低与并行任务的文件冲突面），
 * 新增查询独立成层，沿用同一套「原生 SQL + 测试注入」模式：
 *   - 生产：createPrismaRedeemAdminOps(tx 或 prisma) 直接下发 SQL
 *   - 测试：setRedeemAdminOpsFactoryForTest 注入内存实现（见 tests/admin-redeem-ops.test.ts）
 */

import { Prisma } from '@prisma/client';
import type { RawRedeemClient } from './redeem-data.js';

/** 批次汇总行（batch 为 null 表示未分批的散码） */
export interface RedeemBatchStat {
  batch: string | null;
  total: number;
  active: number;
  used: number;
  disabled: number;
  days: number;
  firstCreatedAt: Date | null;
  lastCreatedAt: Date | null;
}

/** 核销记录行：已核销码 + 对应的会员发放流水（vip_grant_logs.source='redeem'） */
export interface RedeemRedemptionRow {
  code: string;
  days: number;
  usedBy: string | null;
  usedAt: Date | null;
  /** 发放流水天数；无流水（历史数据或发放链路变更）时为 null */
  grantDays: number | null;
  beforeExpireAt: Date | null;
  afterExpireAt: Date | null;
  grantedAt: Date | null;
}

export interface RedemptionFilter {
  /** 按兑换码 / 兑换用户模糊匹配 */
  keyword?: string;
  skip: number;
  take: number;
}

export interface RedeemAdminOps {
  /** 按批次聚合统计，最多返回 500 组 */
  batchStats(): Promise<RedeemBatchStat[]>;
  /** 已核销码列表（含发放流水），按核销时间倒序 */
  listRedemptions(filter: RedemptionFilter): Promise<{ rows: RedeemRedemptionRow[]; total: number }>;
}

interface RawBatchRow {
  batch: string | null;
  total: number | bigint;
  active: number | bigint;
  used: number | bigint;
  disabled: number | bigint;
  days: number | bigint | null;
  first_created_at: unknown;
  last_created_at: unknown;
}

interface RawRedemptionRow {
  code: string;
  days: number | bigint | null;
  used_by: string | null;
  used_at: unknown;
  grant_days: number | bigint | null;
  before_expire_at: unknown;
  after_expire_at: unknown;
  granted_at: unknown;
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

/** 生产实现：全部走原生 SQL，绑定在传入的 client 上 */
export function createPrismaRedeemAdminOps(base: RawRedeemClient): RedeemAdminOps {
  return {
    async batchStats() {
      const rows = await base.$queryRaw<RawBatchRow[]>`
        SELECT
          batch,
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) AS used,
          SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
          MAX(days) AS days,
          MIN(created_at) AS first_created_at,
          MAX(created_at) AS last_created_at
        FROM redeem_codes
        GROUP BY batch
        ORDER BY (batch IS NULL) ASC, MAX(created_at) DESC
        LIMIT 500
      `;
      return rows.map((row) => ({
        batch: row.batch === null ? null : String(row.batch),
        total: toNum(row.total),
        active: toNum(row.active),
        used: toNum(row.used),
        disabled: toNum(row.disabled),
        days: toNum(row.days),
        firstCreatedAt: toDate(row.first_created_at),
        lastCreatedAt: toDate(row.last_created_at),
      }));
    },

    async listRedemptions(filter) {
      // 发放流水通过 related_record_id = 'redeem:<code>' 关联（redeem.ts 兑换链路写入的约定），
      // 并校验 user_id 与核销人一致，避免脏关联
      const conditions: Prisma.Sql[] = [Prisma.sql`r.status = 'used'`];
      if (filter.keyword) {
        const kw = `%${filter.keyword}%`;
        conditions.push(Prisma.sql`(r.code LIKE ${kw} OR r.used_by LIKE ${kw})`);
      }
      const where = Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`;

      const rows = await base.$queryRaw<RawRedemptionRow[]>`
        SELECT
          r.code, r.days, r.used_by, r.used_at,
          g.days AS grant_days,
          g.before_expire_at, g.after_expire_at,
          g.created_at AS granted_at
        FROM redeem_codes r
        LEFT JOIN vip_grant_logs g
          ON g.related_record_id = CONCAT('redeem:', r.code)
         AND g.user_id = r.used_by
        ${where}
        ORDER BY r.used_at DESC
        LIMIT ${filter.take} OFFSET ${filter.skip}
      `;
      const counts = await base.$queryRaw<Array<{ n: number | bigint }>>`
        SELECT COUNT(*) AS n
        FROM redeem_codes r
        ${where}
      `;
      return {
        rows: rows.map((row) => ({
          code: String(row.code),
          days: toNum(row.days),
          usedBy: row.used_by === null ? null : String(row.used_by),
          usedAt: toDate(row.used_at),
          grantDays: row.grant_days === null ? null : toNum(row.grant_days),
          beforeExpireAt: toDate(row.before_expire_at),
          afterExpireAt: toDate(row.after_expire_at),
          grantedAt: toDate(row.granted_at),
        })),
        total: counts[0] ? toNum(counts[0].n) : 0,
      };
    },
  };
}

/** 测试注入点：默认走 Prisma 原生 SQL，测试可替换为内存实现 */
let opsFactory: (base: RawRedeemClient) => RedeemAdminOps = createPrismaRedeemAdminOps;

export function setRedeemAdminOpsFactoryForTest(
  factory: ((base: RawRedeemClient) => RedeemAdminOps) | null,
): void {
  opsFactory = factory ?? createPrismaRedeemAdminOps;
}

export function getRedeemAdminOps(base: RawRedeemClient): RedeemAdminOps {
  return opsFactory(base);
}
