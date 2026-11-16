/**
 * 支付订单数据访问层
 *
 * 为什么单独一层（与 invite-data.ts 同理）：本地 Prisma Client 无法重新生成
 * （安全中心禁止删除 node_modules/.prisma/client 下的产物），生成物里没有
 * purchases 的新增字段与 VipGrantState 枚举。这里全部走原生 SQL，不依赖生成类型：
 *   - 生产：createPrismaPaymentOps(tx 或 prisma) 直接下发 SQL
 *   - 测试：setPaymentOpsFactoryForTest 注入内存实现（见 tests/payment.test.ts）
 *
 * 事务一致性：所有方法都在传入的 client 上执行；发奖链路传的是事务句柄 tx，
 * 因此「订单标记已发 + 会员权益新增 + 发放流水」处于同一个数据库事务。
 */

import { Prisma } from '@prisma/client';
import type { RawSqlClient } from './invite-data.js';

/** 订单状态（与 schema.prisma PurchaseStatus 一致，用字符串承载避免枚举导入） */
export type OrderStatus = 'created' | 'paid' | 'refunded' | 'closed';
/** 权益发放状态（与 schema.prisma VipGrantState 一致） */
export type OrderGrantState = 'none' | 'pending' | 'success' | 'failed';

export interface PurchaseRow {
  id: string;
  userId: string;
  orderNo: string;
  type: string;
  productId: string | null;
  productName: string | null;
  vipDays: number;
  /** 订单金额（元，Decimal 转字符串） */
  amount: string;
  /** 实付金额（分），来自微信查单结果 */
  paidFee: number | null;
  status: OrderStatus;
  payChannel: string | null;
  transactionId: string | null;
  wxOrderId: string | null;
  paidAt: Date | null;
  grantState: OrderGrantState;
  grantAttempts: number;
  grantError: string | null;
  grantNextRetryAt: Date | null;
  grantedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewPurchase {
  id: string;
  userId: string;
  orderNo: string;
  productId: string;
  productName: string;
  vipDays: number;
  /** 金额（元），字符串形式写入 DECIMAL */
  amount: string;
  createdAt: Date;
}

export interface PaidInfo {
  paidAt: Date;
  paidFee: number;
  transactionId: string | null;
  wxOrderId: string | null;
  channelOrderId: string | null;
}

export interface GrantMark {
  state: OrderGrantState;
  attempts: number;
  error: string | null;
  nextRetryAt: Date | null;
  grantedAt: Date | null;
}

export interface AdminOrderFilter {
  status?: OrderStatus;
  grantState?: OrderGrantState;
  orderNo?: string;
  userId?: string;
  /** 限定商品集合：后台按「正式 / 体验」分类时传入对应商品 ID 列表 */
  productIds?: string[];
  /** 仅看异常订单（发放失败 / 长时间未支付 / 金额不一致 / 已退款但权益未回收） */
  abnormalOnly?: boolean;
  /** 供 abnormalOnly 计算「未支付超时」与金额校验的当前时间 */
  now?: Date;
  skip: number;
  take: number;
}

export interface PaymentOps {
  purchase: {
    create(row: NewPurchase): Promise<void>;
    findByOrderNo(orderNo: string): Promise<PurchaseRow | null>;
    listByUser(userId: string, limit: number): Promise<PurchaseRow[]>;
    /** 条件更新：只有 created 订单能被标记为 paid，返回 false 表示已被处理过 */
    markPaid(orderNo: string, info: PaidInfo): Promise<boolean>;
    /** 未支付订单关闭（用户放弃/超时），同样只作用于 created */
    closeUnpaid(orderNo: string): Promise<boolean>;
    /** 原子领取发奖任务：把 grant_next_retry_at 推到 leaseUntil */
    claimGrant(orderNo: string, now: Date, leaseUntil: Date): Promise<boolean>;
    markGrant(orderNo: string, mark: GrantMark): Promise<void>;
    listGrantDue(now: Date, limit: number): Promise<PurchaseRow[]>;
    listForAdmin(filter: AdminOrderFilter): Promise<{ rows: PurchaseRow[]; total: number }>;
  };
  user: {
    findOpenId(userId: string): Promise<string | null>;
  };
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toNum(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** DECIMAL(10,2) 在原生查询里可能回来字符串或 Decimal 对象，统一成两位小数字符串 */
function toAmount(value: unknown): string {
  if (value === null || value === undefined) return '0.00';
  const parsed = Number(String(value));
  return Number.isFinite(parsed) ? parsed.toFixed(2) : '0.00';
}

interface RawPurchaseRow {
  id: string;
  user_id: string;
  order_no: string;
  type: string;
  product_id: string | null;
  product_name: string | null;
  vip_days: number | bigint | null;
  amount: unknown;
  paid_fee: number | bigint | null;
  status: string;
  pay_channel: string | null;
  transaction_id: string | null;
  wx_order_id: string | null;
  paid_at: unknown;
  grant_state: string | null;
  grant_attempts: number | bigint | null;
  grant_error: string | null;
  grant_next_retry_at: unknown;
  granted_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

function mapPurchase(row: RawPurchaseRow): PurchaseRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    orderNo: String(row.order_no),
    type: String(row.type),
    productId: row.product_id ? String(row.product_id) : null,
    productName: row.product_name ? String(row.product_name) : null,
    vipDays: toNum(row.vip_days),
    amount: toAmount(row.amount),
    paidFee: row.paid_fee === null || row.paid_fee === undefined ? null : toNum(row.paid_fee),
    status: String(row.status) as OrderStatus,
    payChannel: row.pay_channel ? String(row.pay_channel) : null,
    transactionId: row.transaction_id ? String(row.transaction_id) : null,
    wxOrderId: row.wx_order_id ? String(row.wx_order_id) : null,
    paidAt: toDate(row.paid_at),
    grantState: (row.grant_state ? String(row.grant_state) : 'none') as OrderGrantState,
    grantAttempts: toNum(row.grant_attempts),
    grantError: row.grant_error ? String(row.grant_error) : null,
    grantNextRetryAt: toDate(row.grant_next_retry_at),
    grantedAt: toDate(row.granted_at),
    createdAt: toDate(row.created_at) as Date,
    updatedAt: toDate(row.updated_at) as Date,
  };
}

/** 查询列固定写死，避免 SELECT * 把未来新增的敏感字段带出来 */
const PURCHASE_COLUMNS = Prisma.raw(`
  id, user_id, order_no, type, product_id, product_name, vip_days, amount, paid_fee,
  status, pay_channel, transaction_id, wx_order_id, paid_at,
  grant_state, grant_attempts, grant_error, grant_next_retry_at, granted_at,
  created_at, updated_at
`);

export function createPrismaPaymentOps(base: RawSqlClient): PaymentOps {
  return {
    purchase: {
      async create(row) {
        await base.$executeRaw`
          INSERT INTO purchases
            (id, user_id, order_no, type, product_id, product_name, vip_days, amount,
             status, pay_channel, grant_state, grant_attempts, created_at, updated_at)
          VALUES
            (${row.id}, ${row.userId}, ${row.orderNo}, 'membership', ${row.productId},
             ${row.productName}, ${row.vipDays}, ${row.amount},
             'created', 'wxpay', 'none', 0, ${row.createdAt}, ${row.createdAt})
        `;
      },

      async findByOrderNo(orderNo) {
        const rows = await base.$queryRaw<RawPurchaseRow[]>`
          SELECT ${PURCHASE_COLUMNS}
          FROM purchases
          WHERE order_no = ${orderNo}
          LIMIT 1
        `;
        const row = rows[0];
        return row ? mapPurchase(row) : null;
      },

      async listByUser(userId, limit) {
        const rows = await base.$queryRaw<RawPurchaseRow[]>`
          SELECT ${PURCHASE_COLUMNS}
          FROM purchases
          WHERE user_id = ${userId}
          ORDER BY created_at DESC
          LIMIT ${limit}
        `;
        return rows.map(mapPurchase);
      },

      async markPaid(orderNo, info) {
        // 条件更新是支付幂等的第一道闸：重复通知只有第一次能把 created 改成 paid
        const affected = await base.$executeRaw`
          UPDATE purchases
          SET status = 'paid',
              paid_at = ${info.paidAt},
              paid_fee = ${info.paidFee},
              transaction_id = ${info.transactionId},
              wx_order_id = ${info.wxOrderId},
              pay_channel = 'wxpay',
              grant_state = 'pending',
              updated_at = NOW(3)
          WHERE order_no = ${orderNo} AND status = 'created'
        `;
        return affected === 1;
      },

      async closeUnpaid(orderNo) {
        const affected = await base.$executeRaw`
          UPDATE purchases
          SET status = 'closed', updated_at = NOW(3)
          WHERE order_no = ${orderNo} AND status = 'created'
        `;
        return affected === 1;
      },

      async claimGrant(orderNo, now, leaseUntil) {
        const affected = await base.$executeRaw`
          UPDATE purchases
          SET grant_next_retry_at = ${leaseUntil}, updated_at = NOW(3)
          WHERE order_no = ${orderNo}
            AND status = 'paid'
            AND grant_state IN ('pending', 'failed')
            AND (grant_next_retry_at IS NULL OR grant_next_retry_at <= ${now})
        `;
        return affected === 1;
      },

      async markGrant(orderNo, mark) {
        await base.$executeRaw`
          UPDATE purchases
          SET grant_state = ${mark.state},
              grant_attempts = ${mark.attempts},
              grant_error = ${mark.error},
              grant_next_retry_at = ${mark.nextRetryAt},
              granted_at = ${mark.grantedAt},
              updated_at = NOW(3)
          WHERE order_no = ${orderNo}
        `;
      },

      async listGrantDue(now, limit) {
        const rows = await base.$queryRaw<RawPurchaseRow[]>`
          SELECT ${PURCHASE_COLUMNS}
          FROM purchases
          WHERE status = 'paid'
            AND grant_state IN ('pending', 'failed')
            AND (grant_next_retry_at IS NULL OR grant_next_retry_at <= ${now})
          ORDER BY created_at ASC
          LIMIT ${limit}
        `;
        return rows.map(mapPurchase);
      },

      async listForAdmin(filter) {
        // 显式传入空商品集合 = 该分类下没有商品，必须返回空结果，不能退化成「不过滤」
        if (filter.productIds && filter.productIds.length === 0) {
          return { rows: [], total: 0 };
        }
        const conditions: Prisma.Sql[] = [];
        if (filter.status) conditions.push(Prisma.sql`status = ${filter.status}`);
        if (filter.grantState) conditions.push(Prisma.sql`grant_state = ${filter.grantState}`);
        if (filter.orderNo) conditions.push(Prisma.sql`order_no = ${filter.orderNo}`);
        if (filter.userId) conditions.push(Prisma.sql`user_id = ${filter.userId}`);
        if (filter.productIds && filter.productIds.length > 0) {
          conditions.push(
            Prisma.sql`product_id IN (${Prisma.join(filter.productIds.map((id) => Prisma.sql`${id}`))})`,
          );
        }
        if (filter.abnormalOnly) {
          const now = filter.now ?? new Date();
          const overdueAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          conditions.push(
            Prisma.sql`(
              (status = 'paid' AND grant_state = 'failed')
              OR (status = 'paid' AND grant_state = 'pending' AND paid_at < ${new Date(now.getTime() - 60 * 60 * 1000)})
              OR (status = 'created' AND created_at < ${overdueAt})
              OR (paid_fee IS NOT NULL AND paid_fee <> ROUND(amount * 100))
              OR (status = 'refunded' AND grant_state = 'success')
            )`,
          );
        }
        const where =
          conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;

        const rows = await base.$queryRaw<RawPurchaseRow[]>`
          SELECT ${PURCHASE_COLUMNS}
          FROM purchases
          ${where}
          ORDER BY created_at DESC
          LIMIT ${filter.take} OFFSET ${filter.skip}
        `;
        const counts = await base.$queryRaw<Array<{ n: number | bigint }>>`
          SELECT COUNT(*) AS n FROM purchases ${where}
        `;
        const total = counts[0] ? toNum(counts[0].n) : 0;
        return { rows: rows.map(mapPurchase), total };
      },
    },

    user: {
      async findOpenId(userId) {
        const rows = await base.$queryRaw<Array<{ open_id: string }>>`
          SELECT open_id FROM users WHERE id = ${userId} LIMIT 1
        `;
        const row = rows[0];
        return row ? String(row.open_id) : null;
      },
    },
  };
}

/** 测试注入点：默认走 Prisma 原生 SQL，测试可替换为内存实现 */
let opsFactory: (base: RawSqlClient) => PaymentOps = createPrismaPaymentOps;

export function setPaymentOpsFactoryForTest(factory: ((base: RawSqlClient) => PaymentOps) | null): void {
  opsFactory = factory ?? createPrismaPaymentOps;
}

export function getPaymentOps(base: RawSqlClient): PaymentOps {
  return opsFactory(base);
}
