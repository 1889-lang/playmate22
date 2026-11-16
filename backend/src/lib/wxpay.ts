/**
 * 微信小程序虚拟支付（米大师 / xpay）服务端封装
 *
 * 依据官方文档（2026-11 核对）：
 *   - 客户端 wx.requestVirtualPayment（基础库 ≥ 2.19.2）
 *   - 签名：paySig = to_hex(hmac_sha256(appKey, uri + '&' + signData))
 *          signature = to_hex(hmac_sha256(sessionKey, signData))
 *   - 查单：POST https://api.weixin.qq.com/xpay/query_order?access_token=..&pay_sig=..
 *          body { openid, env, order_id }
 *   - 支付结果推送：xpay_goods_deliver_notify（明文 JSON，无签名，必须主动查单核对）
 *
 * 安全约定：
 *   - appKey / AppSecret 只从环境变量读取，不接受任何请求参数覆盖
 *   - session_key 只在一个函数调用栈内用于计算 signature，不落库、不返回前端、不写日志
 *   - 任何日志只记录 errcode 与状态码，绝不记录 appKey、session_key、签名原文
 *   - signData 一旦序列化就原样下发，不做二次序列化（否则 paySig 必然失败）
 */

import { createHmac } from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from './errors.js';

const QUERY_ORDER_PATH = '/xpay/query_order';
const QUERY_ORDER_URL = `https://api.weixin.qq.com${QUERY_ORDER_PATH}`;
const STABLE_TOKEN_URL = 'https://api.weixin.qq.com/cgi-bin/stable_token';
/** 微信接口超时：虚拟支付查单正常 1 秒内返回，5 秒足够且不会拖住回调 */
const REQUEST_TIMEOUT_MS = 5000;

/* ------------------------------ 配置 ------------------------------ */

export interface VpayConfig {
  offerId: string;
  /** 与 env 对应的 AppKey（env=0 现网，env=1 沙箱） */
  appKey: string;
  /** 0=现网，1=沙箱 */
  env: 0 | 1;
}

export type VpayConfigResolution =
  | { ok: true; config: VpayConfig }
  | { ok: false; code: 'PAY_NOT_CONFIGURED' | 'PAY_CONFIG_INCOMPLETE' };

/**
 * 解析虚拟支付配置。
 * offerId 与对应环境的 AppKey 必须同时存在；env=1 时只认沙箱 AppKey，
 * 用错环境密钥会直接导致 paySig 校验失败（-15006），不能互相兜底。
 */
export function resolveVpayConfig(): VpayConfigResolution {
  const offerId = env.WECHAT_VPAY_OFFER_ID;
  const sandbox = env.WECHAT_VPAY_ENV === 1;
  const appKey = sandbox ? env.WECHAT_VPAY_APP_KEY_SANDBOX : env.WECHAT_VPAY_APP_KEY;
  if (!offerId && !appKey) return { ok: false, code: 'PAY_NOT_CONFIGURED' };
  if (!offerId || !appKey) return { ok: false, code: 'PAY_CONFIG_INCOMPLETE' };
  return { ok: true, config: { offerId, appKey, env: sandbox ? 1 : 0 } };
}

/* ------------------------------ 签名 ------------------------------ */

/** paySig = hex(hmac_sha256(appKey, uri + '&' + signData)) */
export function calcPaySig(uri: string, signData: string, appKey: string): string {
  return createHmac('sha256', appKey).update(`${uri}&${signData}`, 'utf8').digest('hex');
}

/** signature = hex(hmac_sha256(sessionKey, signData)) */
export function calcSignature(signData: string, sessionKey: string): string {
  return createHmac('sha256', sessionKey).update(signData, 'utf8').digest('hex');
}

/** 客户端拉起支付时，paySig 的 uri 固定为 requestVirtualPayment（不是 URL，不带参数） */
export const CLIENT_PAY_URI = 'requestVirtualPayment';

export interface PayParamsInput {
  offerId: string;
  env: number;
  appKey: string;
  sessionKey: string;
  productId: string;
  /** 道具单价，单位：分；必须与微信后台道具价格一致 */
  goodsPriceFen: number;
  outTradeNo: string;
  /** 透传字段，支付成功推送会原样带回，用于二次核对订单来源 */
  attach: string;
}

export interface PayParams {
  /** 原样下发的 JSON 字符串，前端不得重新序列化 */
  signData: string;
  paySig: string;
  signature: string;
  mode: 'short_series_goods';
  env: number;
}

/**
 * 构造 signData 与两个签名。
 *
 * 键序固定为官方示例顺序：offerId, buyQuantity, env, currencyType, productId,
 * goodsPrice, outTradeNo, attach。JSON.stringify 的键序即插入顺序，一次成形后
 * paySig 与 signature 都基于这同一个字符串，调用方必须原样透传给前端。
 */
export function buildPayParams(input: PayParamsInput): PayParams {
  const signData = JSON.stringify({
    offerId: input.offerId,
    buyQuantity: 1,
    env: input.env,
    currencyType: 'CNY',
    productId: input.productId,
    goodsPrice: input.goodsPriceFen,
    outTradeNo: input.outTradeNo,
    attach: input.attach,
  });
  return {
    signData,
    paySig: calcPaySig(CLIENT_PAY_URI, signData, input.appKey),
    signature: calcSignature(signData, input.sessionKey),
    mode: 'short_series_goods',
    env: input.env,
  };
}

/* ------------------------------ access_token ------------------------------ */

interface TokenCache {
  token: string;
  /** 提前 5 分钟过期，避免临界点失效 */
  expiresAt: number;
}

let tokenCache: TokenCache | null = null;

/**
 * 获取接口调用凭证。
 * 使用 stable_token（比 getAccessToken 稳定，不会被其它服务刷掉），
 * 成功后在内存缓存到过期前 5 分钟；多实例各自缓存，不做分布式共享。
 */
export async function getAccessToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.expiresAt > now) return tokenCache.token;

  const appId = env.WECHAT_APP_ID;
  const appSecret = env.WECHAT_APP_SECRET;
  if (!appId || !appSecret) {
    throw new AppError(503, 'WECHAT_NOT_CONFIGURED', '微信登录/支付未配置，暂不可用');
  }

  const body = JSON.stringify({
    grant_type: 'client_credential',
    appid: appId,
    secret: appSecret,
    force_refresh: false,
  });

  const payload = await postJson<{ access_token?: unknown; expires_in?: unknown; errcode?: unknown; errmsg?: unknown }>(
    STABLE_TOKEN_URL,
    body,
  );

  const errcode = typeof payload.errcode === 'number' ? payload.errcode : 0;
  const token = typeof payload.access_token === 'string' ? payload.access_token : '';
  if (errcode !== 0 || !token) {
    // 不记录 secret 与响应原文，只带错误码
    throw new AppError(502, 'WECHAT_TOKEN_ERROR', '微信接口凭证获取失败，请稍后重试', { errcode });
  }

  const expiresIn = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 7200;
  tokenCache = { token, expiresAt: now + Math.max(60, expiresIn - 300) * 1000 };
  return token;
}

/** 仅测试使用：清空 token 缓存，避免用例之间互相影响 */
export function __clearTokenCacheForTest(): void {
  tokenCache = null;
}

/* ------------------------------ 错误码 ------------------------------ */

/**
 * 微信虚拟支付错误码（对照官方「错误码」表，2026-11 核对）。
 * 这里只收录本模块需要区别对待的两个：
 *   - 268490003 签名错误（pay_sig / signature 校验失败）
 *   - 268490009 用户 session_key 不存在或已过期，请重新登录
 * 其余错误码统一归到 WECHAT_PAY_QUERY_FAILED，不臆测含义。
 */
export const VPAY_ERR_SIGN_INVALID = 268490003;
export const VPAY_ERR_SESSION_KEY_EXPIRED = 268490009;

/**
 * 查单错误码 → 对外响应。
 *
 * 这两个错误码性质完全不同，此前代码把注释写成 268490009、判断却写成
 * 268490003，等于「session_key 过期」永远走不到专门分支，现按官方定义修正：
 *   - 268490009 用户态问题：重试同一请求不会自愈，必须让用户重新进入页面
 *     换取新的登录态，故返回 401 + 可识别 code；小程序 request 层对 401 是
 *     「清 token → 静默重新登录 → 重试一次」，不会把用户降级成游客。
 *   - 268490003 服务端问题：appKey 或参与签名的字节不一致，属于我方故障，
 *     必须保留为 5xx 以便监控告警，不能伪装成「稍后重试」。
 */
function mapQueryOrderError(errcode: number): AppError {
  if (errcode === VPAY_ERR_SESSION_KEY_EXPIRED) {
    return new AppError(401, 'WECHAT_SESSION_EXPIRED', '微信登录状态已失效，请重新进入页面后重试', { errcode });
  }
  if (errcode === VPAY_ERR_SIGN_INVALID) {
    return new AppError(502, 'PAY_SIGN_INVALID', '微信支付签名校验失败，请稍后重试', { errcode });
  }
  return new AppError(502, 'WECHAT_PAY_QUERY_FAILED', '微信支付订单查询失败，请稍后重试', { errcode });
}

/* ------------------------------ 查单 ------------------------------ */

export interface VirtualOrderInfo {
  orderId: string;
  /**
   * 订单状态（官方 query_order 枚举，2026-11 核对）：
   *   0 订单初始化（未创建成功，不可用于支付）
   *   1 订单创建成功
   *   2 订单已经支付，待发货
   *   3 订单发货中
   *   4 订单已发货
   *   5 订单退款：商户侧扣款完成
   *   6 订单已经关闭（不可再使用）
   *   7 订单退款失败
   *   8 订单退款：用户侧收款完成
   *   9 回收广告金完成
   *  10 分账回退完成
   * 注意：5 是「已退款」而不是「退款中」，此前注释写成「5 退款中」是错的。
   */
  status: number;
  /** 订单金额（分） */
  orderFee: number;
  /** 用户实付（分） */
  paidFee: number;
  /** 支付/退款时间（unix 秒），未支付为 0 */
  paidTime: number;
  wxOrderId: string | null;
  wxpayOrderId: string | null;
  channelOrderId: string | null;
  /** 0 普通虚拟支付 1 普通退款 7 iOS 支付 8 iOS 退款；退款单是独立订单 */
  orderType: number;
  envType: number;
}

export interface QueryOrderInput {
  openid: string;
  env: number;
  orderId: string;
}

/** 判定为「已支付」的订单状态：2=已支付待发货，3=发货中，4=已发货 */
export const PAID_ORDER_STATUSES: readonly number[] = [2, 3, 4];
/** 6=已关闭（不可再使用） */
export const CLOSED_ORDER_STATUS = 6;

/**
 * 主动查单（服务端验单的唯一依据）。
 *
 * 为什么要主动查：xpay 的支付结果推送是明文 JSON，无法用签名证明来源，
 * 任何人都能向回调地址 POST 伪造的「已支付」通知。因此回调只作为触发信号，
 * 真正决定是否发货的是这里返回的订单状态与金额。
 */
export async function queryVirtualOrder(input: QueryOrderInput): Promise<VirtualOrderInfo> {
  const config = currentVpayConfig();
  if (!config.ok) {
    throw new AppError(503, config.code, '微信支付未配置或配置不完整，暂不可用');
  }

  const accessToken = await currentAccessToken()();
  const body = JSON.stringify({ openid: input.openid, env: input.env, order_id: input.orderId });
  // pay_sig 参与签名的 body 必须与实际发送的 body 逐字一致
  const paySig = calcPaySig(QUERY_ORDER_PATH, body, config.config.appKey);
  const url = `${QUERY_ORDER_URL}?access_token=${encodeURIComponent(accessToken)}&pay_sig=${paySig}`;

  const payload = await postJson<{
    errcode?: unknown;
    errmsg?: unknown;
    order?: Record<string, unknown>;
  }>(url, body);

  const errcode = typeof payload.errcode === 'number' ? payload.errcode : 0;
  if (errcode !== 0) {
    throw mapQueryOrderError(errcode);
  }

  const order = payload.order;
  if (!order || typeof order !== 'object') {
    throw new AppError(502, 'WECHAT_PAY_QUERY_FAILED', '微信支付订单查询返回数据异常');
  }

  return {
    orderId: str(order.order_id),
    status: num(order.status),
    orderFee: num(order.order_fee),
    paidFee: num(order.paid_fee),
    paidTime: num(order.paid_time),
    wxOrderId: optStr(order.wx_order_id),
    wxpayOrderId: optStr(order.wxpay_order_id),
    channelOrderId: optStr(order.channel_order_id),
    orderType: num(order.order_type),
    envType: num(order.env_type),
  };
}

/* ------------------------------ HTTP ------------------------------ */

async function postJson<T>(url: string, body: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new AppError(502, 'WECHAT_PAY_UPSTREAM_ERROR', '微信支付服务暂时不可用，请稍后重试');
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof AppError) throw error;
    // 超时 / DNS / 网络中断：不透出底层错误，也不记录含密钥的 URL
    throw new AppError(502, 'WECHAT_PAY_UPSTREAM_ERROR', '微信支付服务暂时不可用，请稍后重试');
  } finally {
    clearTimeout(timer);
  }
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/* ------------------------------ 测试注入 ------------------------------ */

type QueryOrderImpl = (input: QueryOrderInput) => Promise<VirtualOrderInfo>;
type TokenImpl = () => Promise<string>;

let queryOrderOverride: QueryOrderImpl | null = null;
let tokenOverride: TokenImpl | null = null;
let configOverride: VpayConfigResolution | null = null;

/**
 * 仅供自动化测试注入微信接口替身；生产代码不得调用。
 * 传 null 恢复真实实现（读取环境变量 + 请求微信接口）。
 */
export function __setWxpayForTest(
  options: { queryOrder?: QueryOrderImpl; accessToken?: TokenImpl; config?: VpayConfigResolution } | null,
): void {
  queryOrderOverride = options?.queryOrder ?? null;
  tokenOverride = options?.accessToken ?? null;
  configOverride = options?.config ?? null;
  tokenCache = null;
}

/** 生效的配置解析（测试可覆盖） */
export function currentVpayConfig(): VpayConfigResolution {
  return configOverride ?? resolveVpayConfig();
}

/** 生效的查单实现（测试可覆盖） */
export function currentQueryOrder(): QueryOrderImpl {
  return queryOrderOverride ?? queryVirtualOrder;
}

/** 生效的 token 实现（测试可覆盖） */
export function currentAccessToken(): TokenImpl {
  return tokenOverride ?? getAccessToken;
}
