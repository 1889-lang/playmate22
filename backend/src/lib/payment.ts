/**
 * 会员支付业务核心（下单 → 验单 → 发权益 → 补偿）
 *
 * 设计要点（对应任务书 P3–P6）：
 *   1. 价格与天数只认服务端商品目录（products.ts），客户端只传 productId
 *   2. 是否已支付只认服务端主动查单（wxpay.queryVirtualOrder），
 *      微信的 xpay_goods_deliver_notify 推送是明文 JSON，只能当触发器，不能当凭证
 *   3. 发权益统一走 grantVipMembership（source=payment, role=null），
 *      与邀请奖励共用同一套「顺延不覆盖」逻辑；payment 不会占用邀请月度额度
 *   4. 支付状态与发放状态分开记录：status=paid 之后即使发奖失败，
 *      订单也不会回退，发奖任务按退避重试（grant_state=pending/failed → success）
 *   5. 三重幂等：markPaid 条件更新（created→paid 只成功一次）、
 *      vip_grant_logs(related_record_id,user_id) 唯一约束、发奖任务租约抢占
 */

import { randomBytes } from 'node:crypto';
import { AppError } from './errors.js';
import { grantVipMembership, rewardRetryDelayMs, type InviteTxClient } from './invite.js';
import { findVipProduct, isInternalProduct, isProductOnSale, type VipProduct } from './products.js';
import { isInternalTestUser } from './test-buyers.js';
import { getPaymentOps, type PurchaseRow } from './payment-data.js';
import {
  CLOSED_ORDER_STATUS,
  PAID_ORDER_STATUSES,
  currentQueryOrder,
  currentVpayConfig,
} from './wxpay.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 订单号前缀：便于在微信后台/日志中一眼识别来自本业务 */
const ORDER_NO_PREFIX = 'PM';

/** 发奖任务领取租期：领取后 2 分钟内其它实例不会重复处理同一笔订单 */
export const ORDER_GRANT_CLAIM_LEASE_MS = 2 * 60 * 1000;

/**
 * 生成订单号：PM + yyyyMMddHHmmss（UTC）+ 8 位大写十六进制随机。
 * 长度 24，符合微信「8–32 位、只允许数字字母与 _-|*@」的要求，
 * 不含下划线开头；时间前缀便于人工排查，随机段避免可枚举。
 */
export function generateOrderNo(now: Date = new Date(), random: () => string = defaultRandom): string {
  const stamp = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${ORDER_NO_PREFIX}${stamp}${random()}`;
}

function defaultRandom(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

/* ------------------------------ 下单 ------------------------------ */

export interface CreateOrderInput {
  userId: string;
  productId: string;
  now?: Date;
}

export interface CreateOrderResult {
  order: PurchaseRow;
  product: VipProduct;
}

/**
 * 校验商品可购买性（存在 / 上架 / 内部商品白名单），返回商品配置。
 * 放在下单链路最前面调用：未授权的体验商品请求不必先去换 session_key，
 * 也就不会向微信发起任何无谓的调用。
 */
export function resolvePurchasableProduct(productId: string, userId: string): VipProduct {
  const product = findVipProduct(productId);
  if (!product) {
    throw new AppError(404, 'PRODUCT_NOT_FOUND', '商品不存在');
  }
  if (!isProductOnSale(product)) {
    throw new AppError(403, 'PRODUCT_OFFLINE', '商品已下架，暂不可购买');
  }
  // 内部测试商品：即使知道 productId 直接调接口，非白名单账号同样被拒绝。
  // 判断只认服务端环境变量白名单 + 登录态 userId，客户端无法声称身份。
  if (isInternalProduct(product) && !isInternalTestUser(userId)) {
    throw new AppError(403, 'PRODUCT_NOT_PURCHASABLE', '该商品不在你的可购买范围内');
  }
  return product;
}

/**
 * 创建会员订单（只落本地订单，不产生任何「已支付」状态）。
 *
 * 为什么下单阶段不调微信接口：虚拟支付的道具直购是「客户端带签名直接拉起支付」，
 * 服务端不需要预先在微信侧建单（没有 prepay_id 这一步）。因此下单不会因为
 * 上游超时而留下无法对账的半成品——订单在本地是 created，微信侧在用户真正
 * 付款时才会创建订单，查单以 orderNo 为键天然对齐。
 */
export async function createVipOrder(
  db: InviteTxClient,
  input: CreateOrderInput,
): Promise<CreateOrderResult> {
  const product = resolvePurchasableProduct(input.productId, input.userId);

  const ops = getPaymentOps(db);
  const now = input.now ?? new Date();

  // 订单号唯一索引兜底：极小概率碰撞时换号重试，最多 3 次
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const orderNo = generateOrderNo(now);
    try {
      await ops.purchase.create({
        id: `ord_${orderNo}`,
        userId: input.userId,
        orderNo,
        productId: product.productId,
        productName: product.name,
        vipDays: product.days,
        amount: (product.priceFen / 100).toFixed(2),
        createdAt: now,
      });
      const order = await ops.purchase.findByOrderNo(orderNo);
      if (!order) throw new AppError(500, 'ORDER_CREATE_FAILED', '订单创建失败，请稍后重试');
      return { order, product };
    } catch (error) {
      if (isUniqueViolation(error) && attempt < 2) continue;
      throw error;
    }
  }
  throw new AppError(500, 'ORDER_CREATE_FAILED', '订单创建失败，请稍后重试');
}

/* ------------------------------ 验单 + 发奖 ------------------------------ */

export type VerifyState = 'paid' | 'unpaid' | 'closed' | 'refunded' | 'not_found' | 'mismatch';

export interface VerifyOutcome {
  state: VerifyState;
  /** 本次是否确认为已支付并完成（或已存在）权益发放 */
  granted: boolean;
  /** 权益此前已经发放过（重复通知/重复查询），本次没有增加天数 */
  alreadyGranted: boolean;
  /** 不匹配的具体原因，仅用于日志与调试返回 */
  reason?: 'amount' | 'product' | 'order' | 'status';
}

export interface VerifyOptions {
  /** 要求订单属于该用户（小程序端查询时传入）；推送链路不传，由订单自身 userId 决定 */
  expectUserId?: string;
  /** 推送里带回的道具 ID：与订单商品不一致时不发货 */
  notifyProductId?: string | null;
  now?: Date;
}

/**
 * 服务端验单（唯一发权益依据）。
 *
 * 调用时机：
 *   - 微信支付结果推送（xpay_goods_deliver_notify）→ 只作为「该查一下了」的信号
 *   - 小程序支付成功后主动查询（GET /orders/:orderNo）
 *   - 定时补偿扫描
 *
 * 状态机：
 *   created --查单确认已支付--> paid（同时 grant_state=pending）--> success / failed(重试)
 *   created --查单确认已关闭--> closed（不发权益）
 *   paid --grant 未成功--> 直接重试发奖，不再重复查单（微信侧已确认，避免无谓调用）
 */
export async function verifyAndGrantOrder(
  db: InviteTxClient,
  orderNo: string,
  options: VerifyOptions = {},
): Promise<VerifyOutcome> {
  const ops = getPaymentOps(db);
  const now = options.now ?? new Date();

  const order = await ops.purchase.findByOrderNo(orderNo);
  if (!order) {
    return { state: 'not_found', granted: false, alreadyGranted: false };
  }
  if (options.expectUserId && order.userId !== options.expectUserId) {
    // 订单归属只认库内 userId，绝不因为调用方声称就能操作他人订单
    throw new AppError(403, 'ORDER_NOT_OWNED', '无权操作该订单');
  }
  if (order.status === 'refunded') {
    return { state: 'refunded', granted: false, alreadyGranted: false };
  }
  if (order.status === 'paid') {
    // 已经确认过支付：只差/已完成发奖，不再向微信重复查单
    const grant = await grantOrderVip(db, orderNo, { now });
    return {
      state: 'paid',
      granted: grant.granted,
      alreadyGranted: grant.alreadyGranted === true,
    };
  }

  const product = order.productId ? findVipProduct(order.productId) : null;
  if (!product) {
    // 商品配置被整体删除属于运维事故：宁可不下发，也不能按错误天数发货
    return { state: 'mismatch', granted: false, alreadyGranted: false, reason: 'product' };
  }

  const config = currentVpayConfig();
  if (!config.ok) {
    throw new AppError(503, config.code, '微信支付未配置或配置不完整，暂无法确认支付结果');
  }

  const openId = await ops.user.findOpenId(order.userId);
  if (!openId) {
    throw new AppError(404, 'USER_NOT_FOUND', '订单用户不存在');
  }

  const info = await currentQueryOrder()({ openid: openId, env: config.config.env, orderId: orderNo });

  // 1) 订单号必须回显一致（防止微信返回串单）
  if (info.orderId && info.orderId !== orderNo) {
    return { state: 'mismatch', granted: false, alreadyGranted: false, reason: 'order' };
  }

  // 2) 状态：关闭与未支付都不发货
  if (info.status === CLOSED_ORDER_STATUS) {
    await ops.purchase.closeUnpaid(orderNo);
    return { state: 'closed', granted: false, alreadyGranted: false };
  }
  if (!PAID_ORDER_STATUSES.includes(info.status)) {
    return { state: 'unpaid', granted: false, alreadyGranted: false };
  }

  // 3) 金额：下单时 signData 里的 goodsPrice 就是服务端商品价格，
  //    微信侧订单金额必须与之一致，否则说明商品配置被改过或订单被篡改
  if (info.orderFee !== product.priceFen) {
    return { state: 'mismatch', granted: false, alreadyGranted: false, reason: 'amount' };
  }

  // 4) 商品：推送里带回的 ProductId 必须与订单商品一致
  if (options.notifyProductId && options.notifyProductId !== order.productId) {
    return { state: 'mismatch', granted: false, alreadyGranted: false, reason: 'product' };
  }

  // 5) 标记已支付（条件更新，重复通知只有第一次成功）
  const paidAt = info.paidTime > 0 ? new Date(info.paidTime * 1000) : now;
  await ops.purchase.markPaid(orderNo, {
    paidAt,
    paidFee: info.paidFee,
    transactionId: info.wxpayOrderId,
    wxOrderId: info.wxOrderId,
    channelOrderId: info.channelOrderId,
  });

  const grant = await grantOrderVip(db, orderNo, { now });
  return {
    state: 'paid',
    granted: grant.granted,
    alreadyGranted: grant.alreadyGranted === true,
  };
}

export interface GrantOutcome {
  granted: boolean;
  /** 发奖失败，已标记 failed 并安排退避重试 */
  deferred?: boolean;
  /** 该订单此前已经发放过权益，本次未增加天数 */
  alreadyGranted?: boolean;
  error?: string;
}

/**
 * 为已支付订单发放会员权益（独立事务，可被补偿任务反复调用）。
 *
 * 幂等三层：
 *   - grant_state=success 直接返回（快路径）
 *   - 事务内先锁用户行，再查 vip_grant_logs 是否已有该订单流水
 *   - vip_grant_logs(related_record_id, user_id) 唯一约束兜底（并发双写时后到者失败）
 *
 * 天数取订单快照（vipDays），不取当前商品配置：商品改价改期后历史订单仍按当时天数发放。
 */
export async function grantOrderVip(
  db: InviteTxClient,
  orderNo: string,
  options: { now?: Date } = {},
): Promise<GrantOutcome> {
  const ops = getPaymentOps(db);
  const now = options.now ?? new Date();

  const order = await ops.purchase.findByOrderNo(orderNo);
  if (!order) return { granted: false, error: 'ORDER_NOT_FOUND' };
  if (order.status !== 'paid') {
    // 未支付订单绝不发放权益
    return { granted: false, error: 'ORDER_NOT_PAID' };
  }
  if (order.grantState === 'success') {
    return { granted: true, alreadyGranted: true };
  }
  if (order.vipDays <= 0) {
    return { granted: false, error: 'ORDER_VIP_DAYS_INVALID' };
  }

  const attempts = order.grantAttempts + 1;
  const base = order.paidAt ?? now;

  try {
    const already = await db.$transaction(async (tx) => {
      // 同一用户的并发发奖串行化（邀请奖励、支付、后台授权共用同一把用户行锁）
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${order.userId} FOR UPDATE`;

      const existing = await tx.vipGrantLog.count({
        where: { userId: order.userId, source: 'payment', relatedRecordId: orderNo },
      });
      if (existing > 0) return true;

      // 与邀请奖励共用同一个发放入口：无会员从 base 起算，有会员在原到期时间上顺延
      await grantVipMembership(tx, order.userId, 'payment', orderNo, order.vipDays, base, null);
      return false;
    });

    await ops.purchase.markGrant(orderNo, {
      state: 'success',
      attempts,
      error: null,
      nextRetryAt: null,
      grantedAt: now,
    });
    return { granted: true, alreadyGranted: already };
  } catch (error) {
    // 并发双写命中唯一约束：说明另一个事务已经发过了，等价于成功
    if (isUniqueViolation(error)) {
      await ops.purchase.markGrant(orderNo, {
        state: 'success',
        attempts,
        error: null,
        nextRetryAt: null,
        grantedAt: now,
      });
      return { granted: true, alreadyGranted: true };
    }

    const message = error instanceof Error ? error.message : String(error);
    await ops.purchase.markGrant(orderNo, {
      state: 'failed',
      attempts,
      error: message.slice(0, 255),
      nextRetryAt: new Date(now.getTime() + rewardRetryDelayMs(attempts)),
      grantedAt: null,
    });
    // 不抛出：支付确认接口不能因为发奖失败而返回失败，任务已留痕等待补偿
    return { granted: false, deferred: true, error: message };
  }
}

/* ------------------------------ 补偿 ------------------------------ */

/**
 * 补偿扫描：把到期的待发奖/失败订单重新发一次。
 * 与邀请奖励补偿同构（租约抢占 + 唯一约束），但订单任务独立存在 purchases 表上，
 * 不与 invite_reward_tasks 混表。
 */
export async function retryPendingOrderGrants(
  db: InviteTxClient,
  options: { limit?: number; now?: Date } = {},
): Promise<{ processed: number; granted: number; failed: number }> {
  const now = options.now ?? new Date();
  const ops = getPaymentOps(db);
  const due = await ops.purchase.listGrantDue(now, options.limit ?? 20);

  let granted = 0;
  let failed = 0;
  for (const order of due) {
    const claimed = await ops.purchase.claimGrant(
      order.orderNo,
      now,
      new Date(now.getTime() + ORDER_GRANT_CLAIM_LEASE_MS),
    );
    if (!claimed) continue;

    const outcome = await grantOrderVip(db, order.orderNo, { now });
    if (outcome.granted) granted += 1;
    else failed += 1;
  }
  return { processed: due.length, granted, failed };
}

/* ------------------------------ 支付结果推送 ------------------------------ */

export interface GoodsDeliverNotify {
  event: string;
  openId: string;
  outTradeNo: string;
  env: number;
  productId: string | null;
  quantity: number;
  origPrice: number;
  actualPrice: number;
  attach: string | null;
  transactionId: string | null;
  paidTime: number;
}

/**
 * 解析 xpay_goods_deliver_notify 推送体（官方字段见虚拟支付文档 2.4）。
 * 解析失败返回 null；调用方对 null 一律返回 ErrCode=0 并忽略，
 * 避免微信因为格式不认识而无限重推。
 */
export function parseGoodsDeliverNotify(payload: unknown): GoodsDeliverNotify | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = payload as Record<string, unknown>;
  if (data.Event !== 'xpay_goods_deliver_notify') return null;

  const outTradeNo = typeof data.OutTradeNo === 'string' ? data.OutTradeNo.trim() : '';
  if (!outTradeNo) return null;

  const payInfo = (data.WeChatPayInfo && typeof data.WeChatPayInfo === 'object'
    ? data.WeChatPayInfo
    : {}) as Record<string, unknown>;
  const goods = (data.GoodsInfo && typeof data.GoodsInfo === 'object' ? data.GoodsInfo : {}) as Record<
    string,
    unknown
  >;

  return {
    event: 'xpay_goods_deliver_notify',
    openId: typeof data.OpenId === 'string' ? data.OpenId : '',
    outTradeNo,
    env: typeof data.Env === 'number' ? data.Env : 0,
    productId: typeof goods.ProductId === 'string' && goods.ProductId ? goods.ProductId : null,
    quantity: typeof goods.Quantity === 'number' ? goods.Quantity : 1,
    origPrice: typeof goods.OrigPrice === 'number' ? goods.OrigPrice : 0,
    actualPrice: typeof goods.ActualPrice === 'number' ? goods.ActualPrice : 0,
    attach: typeof goods.Attach === 'string' ? goods.Attach : null,
    transactionId: typeof payInfo.TransactionId === 'string' ? payInfo.TransactionId : null,
    paidTime: typeof payInfo.PaidTime === 'number' ? payInfo.PaidTime : 0,
  };
}

/**
 * 处理支付结果推送。
 * 无论推送来自谁，都回到 verifyAndGrantOrder 主动查单——这是防伪造的核心：
 * 伪造的推送最多让我们去查一次单，未支付订单查回来仍是未支付，不会发货。
 */
export async function handleGoodsDeliverNotify(
  db: InviteTxClient,
  notify: GoodsDeliverNotify,
  options: { now?: Date } = {},
): Promise<VerifyOutcome> {
  return verifyAndGrantOrder(db, notify.outTradeNo, {
    notifyProductId: notify.productId,
    now: options.now,
  });
}

/* ------------------------------ 会员状态 ------------------------------ */

export interface MembershipStatus {
  hasMembership: boolean;
  expiresAt: Date | null;
  /** 剩余天数（向上取整）；无会员为 0 */
  remainingDays: number;
}

/** 读取用户当前会员状态：取所有有效 membership 权益中最晚的到期时间 */
export async function loadMembershipStatus(
  db: InviteTxClient,
  userId: string,
  now: Date = new Date(),
): Promise<MembershipStatus> {
  const row = await db.userEntitlement.findFirst({
    where: { userId, type: 'membership', status: 'active' },
    select: { expiresAt: true },
    orderBy: [{ expiresAt: 'desc' }],
  });
  const expiresAt = row ? (row.expiresAt as Date | null) : null;
  const valid = Boolean(expiresAt && expiresAt.getTime() > now.getTime());
  const remainingDays = valid && expiresAt ? Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS) : 0;
  return {
    hasMembership: valid,
    expiresAt: valid ? expiresAt : null,
    remainingDays,
  };
}

/* ------------------------------ 工具 ------------------------------ */

/** Prisma 唯一约束错误（P2002）：并发发奖时由数据库兜底 */
export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'P2002';
}
