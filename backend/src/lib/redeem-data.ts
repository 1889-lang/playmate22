/**
 * 兑换码数据访问层（原生 SQL，与 invite-data.ts / payment-data.ts 同构）
 *
 * 为什么单独一层（与既有两套数据面同理）：本地 Prisma Client 无法重新生成（安全策略），
 * 新表统一不依赖生成类型：
 *   - 生产：createPrismaRedeemOps(tx 或 prisma) 直接下发 SQL
 *   - 测试：setRedeemOpsFactoryForTest 注入内存实现（见 tests/redeem.test.ts）
 *
 * 并发约定：
 *   - 兑换领取用条件更新 consume（WHERE status='active'）原子抢占，同一码只有一次成功
 *   - 批量生成用 code 唯一索引兜底，冲突码计入 skipped
 */

import { Prisma } from '@prisma/client';

/** 原生 SQL 执行能力（PrismaClient 与交互式事务句柄都满足） */
export interface RawRedeemClient {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

export interface RedeemCodeRow {
  id: string;
  code: string;
  days: number;
  status: 'active' | 'used' | 'disabled';
  note: string | null;
  batch: string | null;
  usedBy: string | null;
  usedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewRedeemCode {
  id: string;
  code: string;
  days: number;
  note: string | null;
  batch: string | null;
}

export interface RedeemAdminFilter {
  status?: 'active' | 'used' | 'disabled';
  batch?: string;
  code?: string;
  skip: number;
  take: number;
}

export interface RedeemOps {
  redeem: {
    findByCode(code: string): Promise<RedeemCodeRow | null>;
    /** 原子领取：仅当 status='active' 时置为 used；返回 false 表示已被领用/停用/不存在 */
    consume(code: string, usedBy: string, usedAt: Date): Promise<boolean>;
    /** 批量写入；code 冲突的行跳过 */
    createBatch(rows: NewRedeemCode[]): Promise<{ inserted: number; skipped: number }>;
    listForAdmin(filter: RedeemAdminFilter): Promise<{ rows: RedeemCodeRow[]; total: number }>;
    findById(id: string): Promise<RedeemCodeRow | null>;
    /** 停用：仅 active 可停用，返回 false 表示状态不允许 */
    disable(id: string, at: Date): Promise<boolean>;
  };
}

interface RawRedeemRow {
  id: string;
  code: string;
  days: number | bigint | null;
  status: string;
  note: string | null;
  batch: string | null;
  used_by: string | null;
  used_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

function mapRow(row: RawRedeemRow): RedeemCodeRow {
  return {
    id: String(row.id),
    code: String(row.code),
    days: row.days === null ? 0 : Number(row.days),
    status: (row.status === 'used' || row.status === 'disabled' ? row.status : 'active') as RedeemCodeRow['status'],
    note: row.note === null ? null : String(row.note),
    batch: row.batch === null ? null : String(row.batch),
    usedBy: row.used_by === null ? null : String(row.used_by),
    usedAt: toDate(row.used_at),
    createdAt: toDate(row.created_at) ?? new Date(0),
    updatedAt: toDate(row.updated_at) ?? new Date(0),
  };
}

const REDEEM_COLUMNS = Prisma.raw(`id, code, days, status, note, batch, used_by, used_at, created_at, updated_at`);

/** 生产实现：全部走原生 SQL，绑定在传入的 client（事务内则为 tx）上 */
export function createPrismaRedeemOps(base: RawRedeemClient): RedeemOps {
  return {
    redeem: {
      async findByCode(code) {
        const rows = await base.$queryRaw<RawRedeemRow[]>`
          SELECT ${REDEEM_COLUMNS} FROM redeem_codes WHERE code = ${code} LIMIT 1
        `;
        const row = rows[0];
        return row ? mapRow(row) : null;
      },

      async consume(code, usedBy, usedAt) {
        const affected = await base.$executeRaw`
          UPDATE redeem_codes
          SET status = 'used', used_by = ${usedBy}, used_at = ${usedAt}, updated_at = ${usedAt}
          WHERE code = ${code} AND status = 'active'
        `;
        return affected === 1;
      },

      async createBatch(rows) {
        let inserted = 0;
        let skipped = 0;
        for (const row of rows) {
          const affected = await base.$executeRaw`
            INSERT INTO redeem_codes (id, code, days, status, note, batch, created_at, updated_at)
            VALUES (${row.id}, ${row.code}, ${row.days}, 'active', ${row.note}, ${row.batch}, NOW(3), NOW(3))
          `.catch(() => 0);
          if (affected === 1) inserted += 1;
          else skipped += 1;
        }
        return { inserted, skipped };
      },

      async listForAdmin(filter) {
        const conditions: Prisma.Sql[] = [];
        if (filter.status) conditions.push(Prisma.sql`status = ${filter.status}`);
        if (filter.batch) conditions.push(Prisma.sql`batch = ${filter.batch}`);
        if (filter.code) conditions.push(Prisma.sql`code = ${filter.code}`);
        const where =
          conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

        const rows = await base.$queryRaw<RawRedeemRow[]>`
          SELECT ${REDEEM_COLUMNS}
          FROM redeem_codes
          ${where}
          ORDER BY created_at DESC
          LIMIT ${filter.take} OFFSET ${filter.skip}
        `;
        const counts = await base.$queryRaw<Array<{ n: number | bigint }>>`
          SELECT COUNT(*) AS n FROM redeem_codes ${where}
        `;
        const total = counts[0] ? Number(counts[0].n) : 0;
        return { rows: rows.map(mapRow), total };
      },

      async findById(id) {
        const rows = await base.$queryRaw<RawRedeemRow[]>`
          SELECT ${REDEEM_COLUMNS} FROM redeem_codes WHERE id = ${id} LIMIT 1
        `;
        const row = rows[0];
        return row ? mapRow(row) : null;
      },

      async disable(id, at) {
        const affected = await base.$executeRaw`
          UPDATE redeem_codes SET status = 'disabled', updated_at = ${at}
          WHERE id = ${id} AND status = 'active'
        `;
        return affected === 1;
      },
    },
  };
}

/** 测试注入点：默认走 Prisma 原生 SQL，测试可替换为内存实现 */
let opsFactory: (base: RawRedeemClient) => RedeemOps = createPrismaRedeemOps;

export function setRedeemOpsFactoryForTest(factory: ((base: RawRedeemClient) => RedeemOps) | null): void {
  opsFactory = factory ?? createPrismaRedeemOps;
}

export function getRedeemOps(base: RawRedeemClient): RedeemOps {
  return opsFactory(base);
}
