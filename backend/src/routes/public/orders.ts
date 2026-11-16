import type { FastifyInstance, FastifyReply } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import type { UserJwtPayload } from '../../plugins/auth.js';
import type { InviteTxClient } from '../../lib/invite.js';
import {
  createVipOrder,
  grantOrderVip,
  handleGoodsDeliverNotify,
  loadMembershipStatus,
  parseGoodsDeliverNotify,
  resolvePurchasableProduct,
  retryPendingOrderGrants,
  verifyAndGrantOrder,
} from '../../lib/payment.js';
import { findInternalTestProduct, listOnSaleProducts, toProductView } from '../../lib/products.js';
import { isInternalTestUser } from '../../lib/test-buyers.js';
import { getPaymentOps } from '../../lib/payment-data.js';
import { buildPayParams, currentVpayConfig } from '../../lib/wxpay.js';
import { currentExchangeKeyImpl, currentWechatConfig } from '../../lib/wechat.js';

const ORDER_NO_PATTERN = /^[0-9A-Za-z_-]{8,32}$/;
const LOGIN_CODE_MAX = 512;

/**
 * 小程序会员支付接口：
 *   GET  /api/public/membership/products   商品与权益说明（公开）
 *   GET  /api/public/membership/status     我的会员状态（需登录）
 *   GET  /api/public/orders                我的订单（需登录）
 *   POST /api/public/orders                创建订单并返回支付参数（需登录）
 *   GET  /api/public/orders/:orderNo       主动查单并同步权益（需登录）
 *   POST /api/public/wxpay/notify          微信支付结果推送（微信服务器调用）
 *
 * 安全边界：
 *   - 身份只取 JWT sub；订单归属只认库内 user_id
 *   - 客户端只能提交 productId 与一次性登录 code，价格/天数/金额全部服务端决定
 *   - 任何"已支付"的结论都来自服务端主动查单，推送只作触发器
 */
export async function publicOrderRoutes(app: FastifyInstance): Promise<void> {
  const db = (): InviteTxClient => getPrisma() as unknown as InviteTxClient;

  /* ---------------- 商品与权益（公开） ---------------- */

  app.get('/membership/products', async () => ({
    products: listOnSaleProducts(),
    benefits: [
      '会员期间解锁全部会员活动',
      '会员期间解锁全部已上架主题',
      '后续新增会员活动自动解锁',
      '会员购买后有效期自动顺延',
    ],
    /** 服务端是否已完成虚拟支付配置；未配置时前端应禁用购买按钮 */
    paymentReady: currentVpayConfig().ok,
  }));

  /* ---------------- 会员状态（需登录） ---------------- */

  app.get('/membership/status', { preHandler: [app.authenticateUser] }, async (request) => {
    const payload = request.user as UserJwtPayload;
    const prisma = db();
    // 惰性补偿：打开会员页时顺带重试未完成的发奖任务（幂等，失败不影响读取）
    await retryPendingOrderGrants(prisma, { limit: 5 }).catch(() => undefined);
    const membership = await loadMembershipStatus(prisma, payload.sub);
    // 内部测试商品只对白名单账号返回：未授权账号拿到 null，前端不渲染测试入口
    const testProduct = isInternalTestUser(payload.sub) ? findInternalTestProduct() : null;
    return {
      hasMembership: membership.hasMembership,
      expiresAt: membership.expiresAt,
      remainingDays: membership.remainingDays,
      isTestBuyer: Boolean(testProduct),
      testProduct: testProduct ? toProductView(testProduct) : null,
    };
  });

  /* ---------------- 我的订单 ---------------- */

  app.get('/orders', { preHandler: [app.authenticateUser] }, async (request) => {
    const payload = request.user as UserJwtPayload;
    const rows = await getPaymentOps(db()).purchase.listByUser(payload.sub, 20);
    return { items: rows.map(toClientOrder) };
  });

  /* ---------------- 下单 ---------------- */

  app.post<{ Body: { productId: string; code: string } }>(
    '/orders',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['productId', 'code'],
          properties: {
            productId: { type: 'string', minLength: 1, maxLength: 64 },
            /** 客户端 wx.login 拿到的一次性 code，仅用于换取计算 signature 的 session_key */
            code: { type: 'string', minLength: 1, maxLength: LOGIN_CODE_MAX },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const prisma = db();
      const productId = request.body.productId.trim();
      const code = request.body.code.trim();
      if (!productId) throw new ValidationError('商品 ID 不能为空');
      if (!code) throw new ValidationError('缺少微信登录凭证，请重新进入页面后重试');

      // 1) 商品可购买性（存在 / 上架 / 内部商品白名单）先判：
      //    未授权账号拿不到体验商品，也不会白白消耗一次 wx.login code
      const product = resolvePurchasableProduct(productId, payload.sub);

      // 2) 支付配置必须完整：缺失时明确报错，绝不返回伪造的支付参数
      const vpay = currentVpayConfig();
      if (!vpay.ok) {
        throw new AppError(
          503,
          vpay.code,
          vpay.code === 'PAY_NOT_CONFIGURED'
            ? '微信支付尚未配置，暂不可购买'
            : '微信支付配置不完整（offerId 与 AppKey 必须成对配置）',
        );
      }
      const wechat = currentWechatConfig();
      if (!wechat.ok) {
        throw new AppError(503, wechat.code, '微信登录配置不可用，暂不可购买');
      }

      // 3) 现换 session_key（不落库）：signature = HMAC-SHA256(sessionKey, signData)
      const session = await currentExchangeKeyImpl()(code, wechat.config);
      const openId = await getPaymentOps(prisma).user.findOpenId(payload.sub);
      if (!openId) throw new AppError(401, 'UNAUTHORIZED', '用户不存在或已注销');
      // 会话必须属于当前登录用户，防止拿别人的 code 为本人下单
      if (session.openId !== openId) {
        throw new AppError(403, 'ORDER_SESSION_MISMATCH', '微信登录状态与当前账号不一致，请重新登录');
      }

      // 4) 落本地订单（created 状态，可追踪；失败不下单）
      const { order } = await createVipOrder(prisma, { userId: payload.sub, productId });

      // 5) 生成支付参数（signData 一次成形，前端原样透传，禁止二次序列化）
      const payment = buildPayParams({
        offerId: vpay.config.offerId,
        env: vpay.config.env,
        appKey: vpay.config.appKey,
        sessionKey: session.sessionKey,
        productId: product.productId,
        goodsPriceFen: product.priceFen,
        outTradeNo: order.orderNo,
        attach: order.orderNo,
      });

      return {
        order: toClientOrder(order),
        pay: {
          signData: payment.signData,
          paySig: payment.paySig,
          signature: payment.signature,
          mode: payment.mode,
          env: payment.env,
        },
      };
    },
  );

  /* ---------------- 主动查单（支付回跳/轮询） ---------------- */

  app.get<{ Params: { orderNo: string } }>(
    '/orders/:orderNo',
    {
      preHandler: [app.authenticateUser],
      schema: {
        params: {
          type: 'object',
          required: ['orderNo'],
          additionalProperties: false,
          properties: {
            orderNo: { type: 'string', pattern: ORDER_NO_PATTERN.source, minLength: 8, maxLength: 32 },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const prisma = db();
      const orderNo = request.params.orderNo;

      const ops = getPaymentOps(prisma);
      const order = await ops.purchase.findByOrderNo(orderNo);
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', '订单不存在');
      if (order.userId !== payload.sub) {
        throw new AppError(403, 'ORDER_NOT_OWNED', '无权查看该订单');
      }

      // 未支付订单若已确认发奖成功则无需再问微信；否则以主动查单结果为准
      let outcome;
      if (order.status === 'paid') {
        const grant = await grantOrderVip(prisma, orderNo);
        outcome = { state: 'paid' as const, granted: grant.granted, alreadyGranted: grant.alreadyGranted === true };
      } else {
        outcome = await verifyAndGrantOrder(prisma, orderNo, { expectUserId: payload.sub });
      }

      const fresh = await ops.purchase.findByOrderNo(orderNo);
      const membership = await loadMembershipStatus(prisma, payload.sub);
      return {
        order: fresh ? toClientOrder(fresh) : null,
        paymentState: outcome.state,
        granted: outcome.granted,
        alreadyGranted: outcome.alreadyGranted,
        membership,
      };
    },
  );

  /* ---------------- 微信支付结果推送 ---------------- */

  /**
   * 虚拟支付发货推送。
   *
   * 该推送是明文 JSON，不具备任何可验证签名，因此不能被当作支付凭证：
   * 收到后一律按 OutTradeNo 回查数据库并调用 /xpay/query_order 主动验单，
   * 只有微信侧返回「已支付 + 金额一致 + 商品一致」才发货。
   * 返回体固定 { ErrCode: 0 } 表示已受理；非 0 会让微信按 2/4/8… 退避重推。
   */
  app.post('/wxpay/notify', async (request, reply: FastifyReply) => {
    const notify = parseGoodsDeliverNotify(request.body);
    if (!notify) {
      // 无法识别的事件：视为已受理，避免无意义重推
      return reply.code(200).send({ ErrCode: 0, ErrMsg: '' });
    }

    try {
      const outcome = await handleGoodsDeliverNotify(db(), notify);
      request.log.info(
        {
          orderNo: notify.outTradeNo,
          state: outcome.state,
          granted: outcome.granted,
          alreadyGranted: outcome.alreadyGranted,
          reason: outcome.reason,
        },
        '虚拟支付发货通知已处理',
      );
      // 订单不存在/未支付/金额不符：返回成功不再重推，异常订单留给后台核对
      return reply.code(200).send({ ErrCode: 0, ErrMsg: '' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 上游查单失败等可恢复错误：让微信重推；错误详情不写入响应体
      request.log.error({ err: message, orderNo: notify.outTradeNo }, '虚拟支付发货通知处理失败');
      return reply.code(200).send({ ErrCode: -1, ErrMsg: 'retry later' });
    }
  });
}

/** 订单对外字段：不暴露 openid、内部主键与微信密钥相关信息 */
function toClientOrder(order: {
  orderNo: string;
  productId: string | null;
  productName: string | null;
  vipDays: number;
  amount: string;
  status: string;
  grantState: string;
  paidAt: Date | null;
  createdAt: Date;
}) {
  return {
    orderNo: order.orderNo,
    productId: order.productId,
    productName: order.productName,
    vipDays: order.vipDays,
    amount: order.amount,
    status: order.status,
    grantState: order.grantState,
    paidAt: order.paidAt,
    createdAt: order.createdAt,
  };
}
