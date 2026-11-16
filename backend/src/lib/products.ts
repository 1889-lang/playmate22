/**
 * 会员商品目录（第一期唯一价格与时长来源）
 *
 * 硬性规则（任务书 P3/P5）：
 *   - 客户端只提交 productId，价格与会员天数一律以本文件为准
 *   - 金额单位统一为「分」，与微信虚拟支付 goodsPrice 字段单位保持一致，
 *     避免前端把 9.9 元传成 9.9 分或多除一次 100
 *   - 商品必须与微信后台「虚拟支付 → 道具管理」中的 productId 完全一致，
 *     改名/改价时必须同时改后台与这里，否则支付会报 -15013（道具价格错误）
 *
 * 本期只开放会员订阅，不创建任何主题道具。
 */

export type VipProductStatus = 'on' | 'off';

/**
 * 商品可见范围：
 *   - public   正式商品：出现在公开商品列表中，任何登录用户可购买
 *   - internal 内部测试商品：不出现在公开列表，只有白名单账号能看见与购买
 * 白名单通过环境变量 WECHAT_VPAY_TEST_USER_IDS 配置，不写死在代码里。
 */
export type VipProductAudience = 'public' | 'internal';

export interface VipProduct {
  /** 微信后台道具 ID，作为唯一键 */
  productId: string;
  /** 展示名称 */
  name: string;
  /** 服务端定价，单位：分 */
  priceFen: number;
  /** 会员时长（天） */
  days: number;
  /** on=上架可购买；off=下架（保留记录，不允许下单） */
  status: VipProductStatus;
  /** 可见范围，默认按 public 处理；缺省视为正式商品 */
  audience?: VipProductAudience;
  /** 微信后台道具备注，便于人工核对（会员7天 / 30天 / 365天） */
  note: string;
}

/**
 * 三档正式会员道具在微信后台的发布状态（当前：**未发布**）。
 *
 * 微信后台「虚拟支付 → 道具管理」目前只发布了内部测试道具 vip_test_1d，
 * vip_week / vip_month / vip_year 尚未发布。此时若把它们置为可购买，
 * 用户点「立即开通」必然被微信拒绝（-15010 道具未发布），
 * 属于「页面看起来能买、实际一定失败」的坏体验，也会污染后续对账。
 *
 * 因此这里用一个开关统一控制销售状态：
 *   false = 保留商品定义与价格，但不进入可购买列表、下单直接 403（当前值）
 *   true  = 微信后台发布道具后，只改这一行即可恢复销售
 * 商品 ID、价格、会员天数、会员页展示逻辑均不受影响。
 */
const FORMAL_GOODS_ON_SALE = false;

/** 正式商品的实际上架状态：由 FORMAL_GOODS_ON_SALE 推导，不单独硬编码 */
const formalStatus: VipProductStatus = FORMAL_GOODS_ON_SALE ? 'on' : 'off';

/** 第一期会员商品（顺序即小程序展示顺序：周 → 月 → 年） */
export const VIP_PRODUCTS: readonly VipProduct[] = [
  { productId: 'vip_week', name: '会员周卡', priceFen: 990, days: 7, status: formalStatus, audience: 'public', note: '会员7天' },
  { productId: 'vip_month', name: '会员月卡', priceFen: 2590, days: 30, status: formalStatus, audience: 'public', note: '会员30天' },
  { productId: 'vip_year', name: '会员年卡', priceFen: 12800, days: 365, status: formalStatus, audience: 'public', note: '会员365天' },
  /**
   * 内部体验商品：现网真实支付联调用，1 元 / 1 天。
   * 不出现在公开商品列表，只有 WECHAT_VPAY_TEST_USER_IDS 中的账号可见、可下单；
   * 微信后台必须同样配置 vip_test_1d（100 分）并处于发布状态，否则支付会报道具错误。
   */
  {
    productId: 'vip_test_1d',
    name: '体验会员（测试）',
    priceFen: 100,
    days: 1,
    status: 'on',
    audience: 'internal',
    note: '会员1天（内部测试，现网）',
  },
];

/** 内部体验商品 ID（小程序仅在白名单账号下展示该入口） */
export const INTERNAL_TEST_PRODUCT_ID = 'vip_test_1d';

/** 按 ID 查商品；不存在的 ID 一律返回 null（调用方必须拒绝下单） */
export function findVipProduct(productId: string): VipProduct | null {
  return VIP_PRODUCTS.find((item) => item.productId === productId) ?? null;
}

/** 是否内部测试商品：需要白名单校验，不能进入公开列表 */
export function isInternalProduct(product: VipProduct | null): boolean {
  return product?.audience === 'internal';
}

/** 内部测试商品（用于白名单展示），不存在或下架返回 null */
export function findInternalTestProduct(): VipProduct | null {
  const product = findVipProduct(INTERNAL_TEST_PRODUCT_ID);
  return product && product.status === 'on' ? product : null;
}

/** 是否可购买：存在且已上架 */
export function isProductOnSale(product: VipProduct | null): product is VipProduct {
  return Boolean(product && product.status === 'on');
}

export interface ProductView {
  productId: string;
  name: string;
  priceFen: number;
  priceText: string;
  days: number;
}

/** 单个商品的对外展示字段（不暴露内部备注与可见范围） */
export function toProductView(product: VipProduct): ProductView {
  return {
    productId: product.productId,
    name: product.name,
    priceFen: product.priceFen,
    priceText: formatPriceFen(product.priceFen),
    days: product.days,
  };
}

/**
 * 对外展示用的商品列表（只暴露价格与时长，不暴露内部备注）。
 * 内部测试商品永远不进入这里——即便白名单账号也只单独返回，避免污染正式商品位。
 */
export function listOnSaleProducts(): ProductView[] {
  return VIP_PRODUCTS.filter((item) => item.status === 'on' && item.audience !== 'internal').map(toProductView);
}

/**
 * 分 → 元文本：990 → '9.9'，2590 → '25.9'，12800 → '128'
 * 只做展示，绝不用于计算（计算一律用分）。
 */
export function formatPriceFen(fen: number): string {
  const value = fen / 100;
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}
