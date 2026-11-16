import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import type { InviteTxClient } from '../../lib/invite.js';
import { getPaymentOps, type OrderGrantState, type OrderStatus } from '../../lib/payment-data.js';
import { VIP_PRODUCTS, findVipProduct } from '../../lib/products.js';

interface OrdersQuery {
  status?: OrderStatus;
  grantState?: OrderGrantState;
  orderNo?: string;
  userId?: string;
  /** formal=正式会员商品；test=内部体验商品（vip_test_1d） */
  productType?: 'formal' | 'test';
  /** 1=仅看异常订单 */
  abnormal?: '1';
  page?: number;
  pageSize?: number;
}

/** 异常订单标记类型（后台展示用，与 payment-data 的 abnormalOnly SQL 条件保持同一口径） */
export type OrderAbnormalFlag =
  | 'grant_failed'
  | 'grant_delayed'
  | 'unpaid_overdue'
  | 'fee_mismatch'
  | 'refunded_with_grant';

export const ORDER_ABNORMAL_LABELS: Record<OrderAbnormalFlag, string> = {
  grant_failed: '权益发放失败',
  grant_delayed: '支付后超过1小时未发放',
  unpaid_overdue: '下单超过24小时未支付',
  fee_mismatch: '实付金额与订单金额不一致',
  refunded_with_grant: '已退款但权益未回收',
};

/** 按行计算异常标记（展示用）；abnormalOnly 筛选在 SQL 层用同一口径执行 */
export function computeAbnormalFlags(row: PurchaseRowLike, now: Date): OrderAbnormalFlag[] {
  const flags: OrderAbnormalFlag[] = [];
  if (row.status === 'paid' && row.grantState === 'failed') {
    flags.push('grant_failed');
  }
  if (
    row.status === 'paid' &&
    row.grantState === 'pending' &&
    row.paidAt !== null &&
    now.getTime() - row.paidAt.getTime() > 60 * 60 * 1000
  ) {
    flags.push('grant_delayed');
  }
  if (row.status === 'created' && now.getTime() - row.createdAt.getTime() > 24 * 60 * 60 * 1000) {
    flags.push('unpaid_overdue');
  }
  if (row.paidFee !== null && Math.round(Number(row.amount) * 100) !== row.paidFee) {
    flags.push('fee_mismatch');
  }
  if (row.status === 'refunded' && row.grantState === 'success') {
    flags.push('refunded_with_grant');
  }
  return flags;
}

/** 计算异常标记所需的最小行结构（与 payment-data PurchaseRow 对齐） */
interface PurchaseRowLike {
  status: string;
  grantState: string;
  paidAt: Date | null;
  createdAt: Date;
  paidFee: number | null;
  amount: string;
}

/**
 * 按商品可见范围取商品 ID 列表。
 * 分类完全由服务端商品目录推导，不靠前端传 productId，避免分类口径漂移。
 */
function productIdsOfType(type: 'formal' | 'test'): string[] {
  return VIP_PRODUCTS.filter((item) =>
    type === 'test' ? item.audience === 'internal' : item.audience !== 'internal',
  ).map((item) => item.productId);
}

/**
 * GET /api/admin/orders —— 会员订单列表（只读）
 *
 * 展示下单、支付、发货三段信息：订单号、用户、商品、金额、订单状态、支付时间、
 * 权益发放状态与失败原因。后台不提供任何"手动标记已支付/手动发货"入口，
 * 支付结论只能来自服务端主动查单，发货只由服务端发奖链路触发。
 */
export async function adminOrderRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: OrdersQuery }>(
    '/orders',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        status: { type: 'string', enum: ['created', 'paid', 'refunded', 'closed'] },
        grantState: { type: 'string', enum: ['none', 'pending', 'success', 'failed'] },
        orderNo: { type: 'string', minLength: 1, maxLength: 32 },
        userId: { type: 'string', minLength: 1, maxLength: 64 },
        productType: { type: 'string', enum: ['formal', 'test'] },
        abnormal: { type: 'string', enum: ['1'] },
      }),
    },
    async (request) => {
      const prisma = getPrisma() as unknown as InviteTxClient;
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { status, grantState, orderNo, userId, productType, abnormal } = request.query;
      const now = new Date();

      const { rows, total } = await getPaymentOps(prisma).purchase.listForAdmin({
        status,
        grantState,
        orderNo: orderNo?.trim(),
        userId: userId?.trim(),
        productIds: productType ? productIdsOfType(productType) : undefined,
        abnormalOnly: abnormal === '1',
        now,
        skip,
        take,
      });

      return {
        items: rows.map((row) => ({
          orderNo: row.orderNo,
          userId: row.userId,
          productId: row.productId,
          productName: row.productName,
          /** 体验会员订单与正式会员订单在列表上一眼可分 */
          productType: row.productId && findVipProduct(row.productId)?.audience === 'internal' ? 'test' : 'formal',
          vipDays: row.vipDays,
          amount: row.amount,
          paidFee: row.paidFee,
          status: row.status,
          payChannel: row.payChannel,
          transactionId: row.transactionId,
          wxOrderId: row.wxOrderId,
          paidAt: row.paidAt,
          grantState: row.grantState,
          grantAttempts: row.grantAttempts,
          grantError: row.grantError,
          grantedAt: row.grantedAt,
          grantNextRetryAt: row.grantNextRetryAt,
          createdAt: row.createdAt,
          /** 异常订单识别结果（空数组 = 正常） */
          abnormalFlags: computeAbnormalFlags(row, now),
        })),
        total,
        page,
        pageSize,
      };
    },
  );
}
