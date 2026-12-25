/**
 * 第一期会员支付测试
 *
 * 覆盖范围（对应任务书第六节）：
 *   商品与下单 / 支付验证 / 会员权益 / 幂等与异常补偿 / 后台可追踪
 *
 * 测试策略：
 *   - 不连真实数据库：注入有状态内存 Prisma 替身 + 内存 PaymentOps
 *   - 不连微信：注入 query_order 替身，可精确控制「已支付/未支付/金额不符/关闭」
 *   - 接口层用 app.inject 走真实 Fastify 管道（含 JWT、schema 校验、错误处理）
 *   - 并发与补偿直接调用 lib 函数，用 AsyncLocalStorage 模拟行锁串行化
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import { type InviteTxClient } from '../src/lib/invite.js';
import {
  setPaymentOpsFactoryForTest,
  type GrantMark,
  type PaidInfo,
  type PaymentOps,
  type PurchaseRow,
} from '../src/lib/payment-data.js';
import {
  createVipOrder,
  generateOrderNo,
  grantOrderVip,
  handleGoodsDeliverNotify,
  loadMembershipStatus,
  parseGoodsDeliverNotify,
  retryPendingOrderGrants,
  verifyAndGrantOrder,
} from '../src/lib/payment.js';
import { VIP_PRODUCTS, findVipProduct, formatPriceFen, type VipProduct } from '../src/lib/products.js';
import { __setInternalTestUsersForTest, parseTestUserIds } from '../src/lib/test-buyers.js';
import {
  __setWxpayForTest,
  calcPaySig,
  calcSignature,
  buildPayParams,
  type VirtualOrderInfo,
} from '../src/lib/wxpay.js';
import { __setWechatForTest } from '../src/lib/wechat.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const APP_KEY = 'test-app-key-not-real';
const SESSION_KEY = 'test-session-key==';

/**
 * 生产配置里三档正式商品的默认上架状态。
 * 必须在任何 before 钩子之前抓取——钩子之后拿到的是本文件临时放开的值，
 * 那样断言「默认不可购买」就等于自己骗自己。
 */
const FORMAL_STATUS_AT_LOAD = VIP_PRODUCTS.filter((p) => p.audience !== 'internal').map((p) => p.status);

/**
 * 只在本测试进程内切换正式商品的上架状态。
 * 生产代码的默认值是 off（微信后台尚未发布这三档道具），
 * 但本文件验证的是支付链路本身（下单 / 签名 / 验单 / 幂等 / 发奖顺延 / 后台查询），
 * 与「道具是否已发布」无关；若不放开，所有走 /orders 的用例都会在第一步
 * 被 PRODUCT_OFFLINE 挡住，等于用上架状态把整条链路的回归测试废掉。
 * 真实默认值由「商品5」用例单独断言。
 */
function setFormalGoodsOnSale(onSale: boolean): void {
  for (const product of VIP_PRODUCTS as VipProduct[]) {
    if (product.audience !== 'internal') product.status = onSale ? 'on' : 'off';
  }
}

before(() => setFormalGoodsOnSale(true));
after(() => setFormalGoodsOnSale(true));

/* ---------------- 内存数据面 ---------------- */

interface FakeUser {
  id: string;
  openId: string;
  status: string;
}

function createStore() {
  return {
    users: new Map<string, FakeUser>(),
    purchases: [] as PurchaseRow[],
    entitlements: [] as Array<Record<string, unknown>>,
    grants: [] as Array<Record<string, unknown>>,
    /** 故障注入：>0 时下一次写权益抛错，用于验证发奖失败补偿 */
    failGrants: 0,
    /** 下一个 query_order 返回的订单状态（测试用例可改） */
    wxStatus: 2 as number,
    wxOrderFeeOverride: null as number | null,
    wxOrderIdMismatch: false,
  };
}
type Store = ReturnType<typeof createStore>;

function p2002(): Error & { code: string } {
  return Object.assign(new Error('Unique constraint failed on the fields: (`related_record_id`,`user_id`)'), {
    code: 'P2002',
  });
}

function matchRow(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if (c.gt !== undefined) {
        if (value === null || value === undefined) return false;
        if ((value as Date).getTime() <= (c.gt as Date).getTime()) return false;
      }
      if (c.gte !== undefined) {
        if (value === null || value === undefined) return false;
        if ((value as Date).getTime() < (c.gte as Date).getTime()) return false;
      }
      if (c.lt !== undefined) {
        if (value === null || value === undefined) return false;
        if ((value as Date).getTime() >= (c.lt as Date).getTime()) return false;
      }
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

function makePrisma(store: Store): PrismaClient {
  const txContext = new AsyncLocalStorage<Array<() => void>>();
  const userLocks = new Map<string, Promise<void>>();

  async function acquireUserLock(userId: string): Promise<() => void> {
    const previous = userLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    userLocks.set(userId, previous.then(() => held));
    await previous;
    return () => {
      release();
      if (userLocks.get(userId) === held) userLocks.delete(userId);
    };
  }

  const userEntitlement = {
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: Record<string, unknown>;
      orderBy?: Array<Record<string, string>>;
    }) => {
      const rows = store.entitlements.filter((e) => matchRow(e, where));
      if (orderBy && orderBy[0] && orderBy[0].expiresAt === 'desc') {
        rows.sort((a, b) => (b.expiresAt as Date).getTime() - (a.expiresAt as Date).getTime());
      }
      return rows[0] ? { ...rows[0] } : null;
    },
    create: async ({ data }: { data: Record<string, unknown> }) => {
      if (store.failGrants > 0) {
        store.failGrants -= 1;
        throw new Error('模拟发奖事务失败');
      }
      const row = { id: 'ue-' + (store.entitlements.length + 1), createdAt: new Date(), ...data };
      store.entitlements.push(row);
      return { ...row };
    },
  };

  const vipGrantLog = {
    count: async ({ where }: { where: Record<string, unknown> }) =>
      store.grants.filter((g) => matchRow(g, where)).length,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      // 与数据库唯一约束 (related_record_id, user_id) 对齐：重复发奖必须失败
      const duplicated = store.grants.some(
        (g) => g.relatedRecordId === data.relatedRecordId && g.userId === data.userId,
      );
      if (duplicated) throw p2002();
      const row = { id: 'vgl-' + (store.grants.length + 1), createdAt: new Date(), ...data };
      store.grants.push(row);
      return { ...row };
    },
  };

  const fake = {
    user: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        const id = where.id as string | undefined;
        return id ? (store.users.get(id) ?? null) : null;
      },
    },
    userEntitlement,
    vipGrantLog,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (/FOR\s+UPDATE/i.test(sql)) {
        const userId = String(values[0]);
        const release = await acquireUserLock(userId);
        const releases = txContext.getStore();
        if (releases) releases.push(release);
        else release();
      }
      return [];
    },
    $executeRaw: async () => 0,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const releases: Array<() => void> = [];
      try {
        return await txContext.run(releases, () => fn(fake));
      } finally {
        for (const release of releases) release();
      }
    },
  };

  return fake as unknown as PrismaClient;
}

/** 内存版 purchases 数据面：语义与 createPrismaPaymentOps 保持一致 */
function makeMemoryPaymentOps(store: Store): PaymentOps {
  const find = (orderNo: string) => store.purchases.find((p) => p.orderNo === orderNo) ?? null;

  return {
    purchase: {
      create: async (row) => {
        if (store.purchases.some((p) => p.orderNo === row.orderNo)) throw p2002();
        store.purchases.push({
          id: row.id,
          userId: row.userId,
          orderNo: row.orderNo,
          type: 'membership',
          productId: row.productId,
          productName: row.productName,
          vipDays: row.vipDays,
          amount: row.amount,
          paidFee: null,
          status: 'created',
          payChannel: null,
          transactionId: null,
          wxOrderId: null,
          paidAt: null,
          grantState: 'none',
          grantAttempts: 0,
          grantError: null,
          grantNextRetryAt: null,
          grantedAt: null,
          createdAt: row.createdAt,
          updatedAt: row.createdAt,
        });
      },
      findByOrderNo: async (orderNo) => {
        const row = find(orderNo);
        return row ? { ...row } : null;
      },
      listByUser: async (userId, limit) =>
        store.purchases
          .filter((p) => p.userId === userId)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
          .slice(0, limit)
          .map((p) => ({ ...p })),
      markPaid: async (orderNo, info: PaidInfo) => {
        const row = find(orderNo);
        if (!row || row.status !== 'created') return false;
        row.status = 'paid';
        row.paidAt = info.paidAt;
        row.paidFee = info.paidFee;
        row.transactionId = info.transactionId;
        row.wxOrderId = info.wxOrderId;
        row.payChannel = 'wxpay';
        row.grantState = 'pending';
        row.updatedAt = info.paidAt;
        return true;
      },
      closeUnpaid: async (orderNo) => {
        const row = find(orderNo);
        if (!row || row.status !== 'created') return false;
        row.status = 'closed';
        return true;
      },
      claimGrant: async (orderNo, now, leaseUntil) => {
        const row = find(orderNo);
        if (!row) return false;
        if (row.status !== 'paid') return false;
        if (row.grantState !== 'pending' && row.grantState !== 'failed') return false;
        if (row.grantNextRetryAt && row.grantNextRetryAt.getTime() > now.getTime()) return false;
        row.grantNextRetryAt = leaseUntil;
        return true;
      },
      markGrant: async (orderNo, mark: GrantMark) => {
        const row = find(orderNo);
        if (!row) return;
        row.grantState = mark.state;
        row.grantAttempts = mark.attempts;
        row.grantError = mark.error;
        row.grantNextRetryAt = mark.nextRetryAt;
        row.grantedAt = mark.grantedAt;
      },
      listGrantDue: async (now, limit) =>
        store.purchases
          .filter(
            (p) =>
              p.status === 'paid' &&
              (p.grantState === 'pending' || p.grantState === 'failed') &&
              (!p.grantNextRetryAt || p.grantNextRetryAt.getTime() <= now.getTime()),
          )
          .slice(0, limit)
          .map((p) => ({ ...p })),
      listForAdmin: async (filter) => {
        if (filter.productIds && filter.productIds.length === 0) return { rows: [], total: 0 };
        const rows = store.purchases.filter((p) => {
          if (filter.status && p.status !== filter.status) return false;
          if (filter.grantState && p.grantState !== filter.grantState) return false;
          if (filter.orderNo && p.orderNo !== filter.orderNo) return false;
          if (filter.userId && p.userId !== filter.userId) return false;
          if (filter.productIds && !filter.productIds.includes(p.productId ?? '')) return false;
          return true;
        });
        return {
          rows: rows.slice(filter.skip, filter.skip + filter.take).map((p) => ({ ...p })),
          total: rows.length,
        };
      },
    },
    user: {
      findOpenId: async (userId) => store.users.get(userId)?.openId ?? null,
    },
  };
}

/* ---------------- 测试脚手架 ---------------- */

function addUser(store: Store, id: string, openId?: string): FakeUser {
  const user: FakeUser = { id, openId: openId ?? `openid-${id}`, status: 'active' };
  store.users.set(id, user);
  return user;
}

function addMembership(store: Store, userId: string, expiresAt: Date, source = 'invite'): void {
  store.entitlements.push({
    id: 'ue-pre-' + (store.entitlements.length + 1),
    userId,
    type: 'membership',
    themeId: null,
    source,
    status: 'active',
    startsAt: new Date(expiresAt.getTime() - 30 * DAY_MS),
    expiresAt,
  });
}

/** 微信查单替身：按 store 中的开关返回不同订单状态 */
function installWxpay(store: Store): void {
  __setWxpayForTest({
    config: { ok: true, config: { offerId: 'offer-test', appKey: APP_KEY, env: 0 } },
    accessToken: async () => 'test-access-token',
    queryOrder: async ({ orderId }) => {
      const order = store.purchases.find((p) => p.orderNo === orderId);
      const baseFee = order?.productId ? (findVipProduct(order.productId)?.priceFen ?? 0) : 0;
      const fee = store.wxOrderFeeOverride ?? baseFee;
      const paid = store.wxStatus === 2;
      const info: VirtualOrderInfo = {
        orderId: store.wxOrderIdMismatch ? 'PM-OTHER-ORDER' : orderId,
        status: store.wxStatus,
        orderFee: fee,
        paidFee: paid ? fee : 0,
        paidTime: paid ? Math.floor(Date.now() / 1000) : 0,
        wxOrderId: 'wx-order-1',
        wxpayOrderId: 'wxpay-txn-1',
        channelOrderId: 'channel-1',
        orderType: 0,
        envType: 1,
      };
      return info;
    },
  });
}

function installWechat(): void {
  __setWechatForTest({
    config: { ok: true, config: { appId: 'wxtest', appSecret: 'secret-test' } },
    exchangeKey: async () => ({ openId: 'openid-user-1', sessionKey: SESSION_KEY }),
  });
}

function resetInjections(): void {
  __setPrismaForTest(null);
  setPaymentOpsFactoryForTest(null);
  __setWxpayForTest(null);
  __setWechatForTest(null);
  __setInternalTestUsersForTest(null);
}

function auth(app: FastifyInstance, userId: string): Record<string, string> {
  return { authorization: `Bearer ${app.jwt.sign({ sub: userId, typ: 'user' })}` };
}

function adminAuth(app: FastifyInstance): Record<string, string> {
  return {
    authorization: `Bearer ${app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' })}`,
  };
}

async function withStore(
  store: Store,
  fn: (app: FastifyInstance, db: InviteTxClient) => Promise<void>,
): Promise<void> {
  const fake = makePrisma(store);
  __setPrismaForTest(fake);
  setPaymentOpsFactoryForTest(() => makeMemoryPaymentOps(store));
  installWxpay(store);
  installWechat();
  const app = await buildApp();
  try {
    await fn(app, fake as unknown as InviteTxClient);
  } finally {
    await app.close();
    resetInjections();
  }
}

/** 建一张已支付订单（跳过下单接口，用于聚焦验单/发奖行为） */
async function createPaidOrderFixture(
  store: Store,
  db: InviteTxClient,
  opts: { userId: string; productId?: string; paidAt?: Date },
): Promise<PurchaseRow> {
  const productId = opts.productId ?? 'vip_month';
  const product = findVipProduct(productId);
  assert.ok(product, '测试商品必须存在');
  const now = opts.paidAt ?? new Date();
  const { order } = await createVipOrder(db, { userId: opts.userId, productId, now });
  const ops = makeMemoryPaymentOps(store);
  await ops.purchase.markPaid(order.orderNo, {
    paidAt: now,
    paidFee: product.priceFen,
    transactionId: 'wxpay-txn-1',
    wxOrderId: 'wx-order-1',
    channelOrderId: 'channel-1',
  });
  const fresh = await ops.purchase.findByOrderNo(order.orderNo);
  assert.ok(fresh);
  return fresh;
}

/* =============================== 商品与下单 =============================== */

test('商品1：三种会员商品 ID、价格（分）与天数映射正确', () => {
  const week = findVipProduct('vip_week');
  const month = findVipProduct('vip_month');
  const year = findVipProduct('vip_year');

  assert.equal(week?.priceFen, 390);
  assert.equal(week?.days, 7);
  assert.equal(month?.priceFen, 990);
  assert.equal(month?.days, 30);
  assert.equal(year?.priceFen, 4990);
  assert.equal(year?.days, 365);

  // 展示文本与价格一致（3.9 / 9.9 / 49.9）
  assert.equal(formatPriceFen(390), '3.9');
  assert.equal(formatPriceFen(990), '9.9');
  assert.equal(formatPriceFen(4990), '49.9');
});

test('商品2：不存在的商品不能下单（404 PRODUCT_NOT_FOUND）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_not_exist', code: 'code-1' },
    });
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().code, 'PRODUCT_NOT_FOUND');
    assert.equal(store.purchases.length, 0, '下单失败不得留下订单');
  });
});

test('商品3：下架商品不能下单（403 PRODUCT_OFFLINE）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  // 临时挂一个下架商品，验证服务端拒绝（真实环境由后台把 status 改为 off）
  const mutable = VIP_PRODUCTS as unknown as VipProduct[];
  mutable.push({ productId: 'vip_off_test', name: '已下架', priceFen: 100, days: 1, status: 'off', note: 'test' });
  try {
    await withStore(store, async (app) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/public/orders',
        headers: auth(app, 'user-1'),
        payload: { productId: 'vip_off_test', code: 'code-1' },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json().code, 'PRODUCT_OFFLINE');
      assert.equal(store.purchases.length, 0);
    });
  } finally {
    mutable.pop();
  }
});

test('商品3b：正式商品默认可售（开关已开启），关闭开关后立即不可购买且定义与价格保留', async () => {
  // 1) 加载时的真实默认状态：三个正式商品都是 on（微信后台道具已发布，FORMAL_GOODS_ON_SALE=true）
  assert.deepEqual(FORMAL_STATUS_AT_LOAD, ['on', 'on', 'on']);

  // 2) 只是不参与销售，商品定义、价格、会员天数都没删
  const week = findVipProduct('vip_week');
  const month = findVipProduct('vip_month');
  const year = findVipProduct('vip_year');
  assert.equal(week?.priceFen, 390);
  assert.equal(week?.days, 7);
  assert.equal(month?.priceFen, 990);
  assert.equal(month?.days, 30);
  assert.equal(year?.priceFen, 4990);
  assert.equal(year?.days, 365);

  // 3) 还原成生产真实状态，验证对外表现
  const store = createStore();
  addUser(store, 'user-1');
  setFormalGoodsOnSale(false);
  try {
    await withStore(store, async (app) => {
      const list = await app.inject({ method: 'GET', url: '/api/public/membership/products' });
      assert.equal(list.statusCode, 200);
      assert.deepEqual(list.json().products, [], '未发布的正式商品不得出现在可购买列表');

      for (const productId of ['vip_week', 'vip_month', 'vip_year']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/public/orders',
          headers: auth(app, 'user-1'),
          payload: { productId, code: 'code-1' },
        });
        assert.equal(res.statusCode, 403, `${productId} 不应可下单`);
        assert.equal(res.json().code, 'PRODUCT_OFFLINE');
      }
      assert.equal(store.purchases.length, 0, '未上架商品不得留下任何订单');
    });
  } finally {
    setFormalGoodsOnSale(true);
  }
});

test('商品4：客户端伪造价格/天数无效（额外字段被剥离，订单金额取服务端配置）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    // 1) 额外传 amount / days：Fastify 默认 removeAdditional 会把白名单外字段剥离，
    //    无论剥离还是拒绝，都不能影响服务端定价
    const forged = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_month', code: 'code-1', amount: 0.01, vipDays: 36500 },
    });
    assert.equal(forged.statusCode, 200);
    assert.equal(store.purchases.length, 1);
    const forgedOrder = store.purchases[0];
    assert.equal(forgedOrder?.amount, '9.90', '伪造 amount 必须被忽略');
    assert.equal(forgedOrder?.vipDays, 30, '伪造 vipDays 必须被忽略');
    assert.equal(forgedOrder?.productId, 'vip_month');
  });
});

test('商品4b：正常下单时订单金额与天数完全由服务端商品目录决定', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    const normal = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_month', code: 'code-1' },
    });
    assert.equal(normal.statusCode, 200);
    const body = normal.json();
    assert.equal(body.order.amount, '9.90');
    assert.equal(body.order.vipDays, 30);
    assert.equal(body.order.productId, 'vip_month');
    assert.equal(store.purchases.length, 1);
    // 未支付前不得出现任何权益
    assert.equal(store.entitlements.length, 0);
  });
});

test('商品5：未登录用户不能创建订单（401）', async () => {
  const store = createStore();
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(store.purchases.length, 0);
  });
});

test('商品6：下单返回可直接拉起支付的参数，signData/paySig/signature 自洽', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    assert.equal(res.statusCode, 200);
    const { order, pay } = res.json();

    assert.equal(pay.mode, 'short_series_goods');
    assert.equal(pay.env, 0);

    const signData = JSON.parse(pay.signData) as Record<string, unknown>;
    assert.equal(signData.offerId, 'offer-test');
    assert.equal(signData.productId, 'vip_week');
    assert.equal(signData.goodsPrice, 390, 'goodsPrice 必须以分为单位');
    assert.equal(signData.outTradeNo, order.orderNo);
    assert.equal(signData.currencyType, 'CNY');
    assert.equal(signData.buyQuantity, 1);
    assert.equal(signData.env, 0);

    // 两个签名必须与官方公式一致：paySig 用 appKey，signature 用 sessionKey
    assert.equal(pay.paySig, calcPaySig('requestVirtualPayment', pay.signData, APP_KEY));
    assert.equal(pay.signature, calcSignature(pay.signData, SESSION_KEY));
    // signData 必须原样透传：再序列化会改变键序导致验签失败
    assert.equal(
      pay.signData,
      buildPayParams({
        offerId: 'offer-test',
        env: 0,
        appKey: APP_KEY,
        sessionKey: SESSION_KEY,
        productId: 'vip_week',
        goodsPriceFen: 390,
        outTradeNo: order.orderNo,
        attach: order.orderNo,
      }).signData,
    );
  });
});

test('商品7：支付配置缺失时不下单、不返回伪造支付参数（503）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app) => {
    __setWxpayForTest({ config: { ok: false, code: 'PAY_NOT_CONFIGURED' } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, 'PAY_NOT_CONFIGURED');
    assert.equal(store.purchases.length, 0);
  });
});

test('商品8：商品列表接口公开可读，且未配置支付时 paymentReady=false', async () => {
  const store = createStore();
  await withStore(store, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/membership/products' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.products.length, 3);
    assert.deepEqual(
      body.products.map((p: { productId: string }) => p.productId),
      ['vip_week', 'vip_month', 'vip_year'],
    );
    assert.equal(body.products[0].priceText, '3.9');
    assert.equal(body.paymentReady, true);

    __setWxpayForTest({ config: { ok: false, code: 'PAY_NOT_CONFIGURED' } });
    const off = await app.inject({ method: 'GET', url: '/api/public/membership/products' });
    assert.equal(off.json().paymentReady, false);
  });
});

/* =============================== 支付验证 =============================== */

test('验单1：微信返回已支付且金额一致 → 订单 paid + 权益发放成功', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app, db) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-1'),
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.paymentState, 'paid');
    assert.equal(body.granted, true);
    assert.equal(body.order.status, 'paid');
    assert.equal(body.order.grantState, 'success');
    assert.ok(body.order.paidAt, 'paidAt 必须记录');

    const order = store.purchases[0];
    assert.ok(order);
    assert.equal(order?.status, 'paid');
    assert.equal(order?.paidFee, 390);
    assert.equal(order?.transactionId, 'wxpay-txn-1');

    // 权益流水：source=payment，role 为空（不占邀请月度额度）
    assert.equal(store.grants.length, 1);
    assert.equal(store.grants[0]?.source, 'payment');
    assert.equal(store.grants[0]?.role, null);
    assert.equal(store.grants[0]?.days, 7);
    void db;
  });
});

test('验单2：未支付订单不发放会员（state=unpaid）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  store.wxStatus = 1; // 仅创建成功，未支付
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-1'),
    });
    const body = res.json();
    assert.equal(body.paymentState, 'unpaid');
    assert.equal(body.granted, false);
    assert.equal(body.order.status, 'created');
    assert.equal(store.entitlements.length, 0);
    assert.equal(store.grants.length, 0);
  });
});

test('验单3：伪造「已支付」推送不能发货（查单仍为未支付）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  store.wxStatus = 1;
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_month', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    // 攻击者直接 POST 一个"发货成功"通知
    const forged = await app.inject({
      method: 'POST',
      url: '/api/public/wxpay/notify',
      payload: {
        Event: 'xpay_goods_deliver_notify',
        OpenId: 'openid-user-1',
        OutTradeNo: orderNo,
        Env: 0,
        WeChatPayInfo: { TransactionId: 'fake-txn', PaidTime: Math.floor(Date.now() / 1000) },
        GoodsInfo: { ProductId: 'vip_month', Quantity: 1, OrigPrice: 990, ActualPrice: 990 },
      },
    });
    // 通知按"已受理"返回，但绝不发货
    assert.equal(forged.statusCode, 200);
    assert.equal(forged.json().ErrCode, 0);
    assert.equal(store.purchases[0]?.status, 'created');
    assert.equal(store.entitlements.length, 0, '伪造通知不得产生任何权益');
    assert.equal(store.grants.length, 0);
  });
});

test('验单4：商品不匹配不发会员（推送 ProductId 与订单不一致）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_week' });
    const notify = parseGoodsDeliverNotify({
      Event: 'xpay_goods_deliver_notify',
      OpenId: 'openid-user-1',
      OutTradeNo: order.orderNo,
      Env: 0,
      GoodsInfo: { ProductId: 'vip_year', Quantity: 1, OrigPrice: 4990, ActualPrice: 4990 },
    });
    assert.ok(notify);
    // 先把订单退回 created，模拟"首次验单"路径
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';

    const outcome = await handleGoodsDeliverNotify(db, notify);
    assert.equal(outcome.state, 'mismatch');
    assert.equal(outcome.reason, 'product');
    assert.equal(store.entitlements.length, 0);
  });
});

test('验单5：金额不匹配不发会员（微信 order_fee 与商品价格不一致）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  store.wxOrderFeeOverride = 1; // 被篡改成 1 分
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_year', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-1'),
    });
    const body = res.json();
    assert.equal(body.paymentState, 'mismatch');
    assert.equal(body.order.status, 'created');
    assert.equal(store.entitlements.length, 0);
  });
});

test('验单6：用户与订单不匹配不能查询/发货（403 ORDER_NOT_OWNED）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  addUser(store, 'user-2', 'openid-user-2');
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-2'),
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, 'ORDER_NOT_OWNED');
    assert.equal(store.entitlements.length, 0);
  });
});

test('验单7：订单不存在返回 404，且不会创建任何权益', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/public/orders/PM20260101000000ABCD1234',
      headers: auth(app, 'user-1'),
    });
    assert.equal(res.statusCode, 404);
    assert.equal(store.entitlements.length, 0);
  });
});

test('验单8：订单号回显不一致（串单）不发会员', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  store.wxOrderIdMismatch = true;
  await withStore(store, async (app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1' });
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';

    const outcome = await verifyAndGrantOrder(db, order.orderNo);
    assert.equal(outcome.state, 'mismatch');
    assert.equal(outcome.reason, 'order');
    assert.equal(store.entitlements.length, 0);
  });
});

test('验单9：微信侧已关闭的订单标记 closed，不发放会员', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  store.wxStatus = 6;
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;
    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-1'),
    });
    assert.equal(res.json().paymentState, 'closed');
    assert.equal(res.json().order.status, 'closed');
    assert.equal(store.entitlements.length, 0);
  });
});

/* =============================== 会员权益 =============================== */

test('权益1：周卡增加 7 天（无会员从支付时间起算）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const paidAt = new Date('2026-11-13T02:00:00.000Z');
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_week', paidAt });
    const outcome = await grantOrderVip(db, order.orderNo, { now: paidAt });
    assert.equal(outcome.granted, true);

    const row = store.entitlements[0];
    assert.ok(row);
    assert.equal((row.expiresAt as Date).getTime(), paidAt.getTime() + 7 * DAY_MS);
    assert.equal(row.source, 'payment');
  });
});

test('权益2：月卡增加 30 天', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const paidAt = new Date('2026-11-13T02:00:00.000Z');
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month', paidAt });
    await grantOrderVip(db, order.orderNo, { now: paidAt });
    const row = store.entitlements[0];
    assert.ok(row);
    assert.equal((row.expiresAt as Date).getTime(), paidAt.getTime() + 30 * DAY_MS);
  });
});

test('权益3：年卡增加 365 天', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const paidAt = new Date('2026-11-13T02:00:00.000Z');
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_year', paidAt });
    await grantOrderVip(db, order.orderNo, { now: paidAt });
    const row = store.entitlements[0];
    assert.ok(row);
    assert.equal((row.expiresAt as Date).getTime(), paidAt.getTime() + 365 * DAY_MS);
  });
});

test('权益4：已有会员正确顺延（不覆盖、不缩短原期限）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  const now = new Date('2026-11-13T02:00:00.000Z');
  const existingExpire = new Date(now.getTime() + 10 * DAY_MS);
  addMembership(store, 'user-1', existingExpire);

  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month', paidAt: now });
    await grantOrderVip(db, order.orderNo, { now });

    const created = store.entitlements[1];
    assert.ok(created);
    assert.equal((created.expiresAt as Date).getTime(), existingExpire.getTime() + 30 * DAY_MS);
    assert.equal((created.startsAt as Date).getTime(), existingExpire.getTime());

    const membership = await loadMembershipStatus(db, 'user-1', now);
    assert.equal(membership.hasMembership, true);
    assert.equal(membership.expiresAt?.getTime(), existingExpire.getTime() + 30 * DAY_MS);
    assert.equal(membership.remainingDays, 40);
  });
});

test('权益5：过期会员从支付成功时间重新计算', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  const now = new Date('2026-11-13T02:00:00.000Z');
  const expired = new Date(now.getTime() - 5 * DAY_MS);
  addMembership(store, 'user-1', expired);

  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_week', paidAt: now });
    await grantOrderVip(db, order.orderNo, { now });

    const created = store.entitlements[1];
    assert.ok(created);
    assert.equal((created.expiresAt as Date).getTime(), now.getTime() + 7 * DAY_MS);
    assert.equal((created.startsAt as Date).getTime(), now.getTime());
  });
});

test('权益6：支付成功后会员状态可正确查询（接口返回 hasMembership 与到期时间）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_month', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;
    await app.inject({ method: 'GET', url: `/api/public/orders/${orderNo}`, headers: auth(app, 'user-1') });

    const status = await app.inject({
      method: 'GET',
      url: '/api/public/membership/status',
      headers: auth(app, 'user-1'),
    });
    assert.equal(status.statusCode, 200);
    const body = status.json();
    assert.equal(body.hasMembership, true);
    assert.equal(body.remainingDays, 30);
    assert.ok(body.expiresAt);
  });
});

test('权益7：支付不占用邀请月度额度，邀请奖励逻辑不受影响', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    // 本月已有 1 次邀请奖励
    store.grants.push({
      id: 'vgl-pre',
      userId: 'user-1',
      source: 'invite',
      role: 'inviter',
      relatedRecordId: 'inv-pre-1',
      days: 7,
      createdAt: new Date(),
    });

    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_week' });
    await grantOrderVip(db, order.orderNo);

    // 邀请额度只统计 source=invite && role=inviter
    const inviteCount = store.grants.filter(
      (g) => g.source === 'invite' && g.role === 'inviter' && g.userId === 'user-1',
    ).length;
    assert.equal(inviteCount, 1, '支付不得增加邀请月度已用次数');

    const paymentGrant = store.grants.find((g) => g.source === 'payment');
    assert.ok(paymentGrant);
    assert.equal(paymentGrant?.role, null, 'payment 来源的 role 必须为空');
  });
});

/* =============================== 幂等与异常 =============================== */

test('幂等1：同一支付通知重复提交不重复发放', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month' });
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';

    const notify = {
      event: 'xpay_goods_deliver_notify',
      openId: 'openid-user-1',
      outTradeNo: order.orderNo,
      env: 0,
      productId: 'vip_month',
      quantity: 1,
      origPrice: 990,
      actualPrice: 990,
      attach: order.orderNo,
      transactionId: 'wxpay-txn-1',
      paidTime: Math.floor(Date.now() / 1000),
    };

    const first = await handleGoodsDeliverNotify(db, notify);
    const second = await handleGoodsDeliverNotify(db, notify);
    const third = await handleGoodsDeliverNotify(db, notify);

    assert.equal(first.granted, true);
    assert.equal(second.alreadyGranted, true);
    assert.equal(third.alreadyGranted, true);
    assert.equal(store.grants.length, 1, '重复通知只能产生一条发放流水');
    assert.equal(store.entitlements.length, 1, '重复通知不能叠加会员天数');
  });
});

test('幂等2：同一订单并发验单不重复发放（行锁 + 唯一约束双保险）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month' });
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';

    const results = await Promise.all([
      verifyAndGrantOrder(db, order.orderNo),
      verifyAndGrantOrder(db, order.orderNo),
      verifyAndGrantOrder(db, order.orderNo),
      verifyAndGrantOrder(db, order.orderNo),
    ]);

    assert.ok(results.every((r) => r.state === 'paid'));
    assert.equal(store.grants.length, 1, '并发验单只能发放一次');
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.purchases[0]?.grantState, 'success');
  });
});

test('幂等3：会员发放失败可重试，重试成功后订单与权益状态一致', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_week' });
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';

    // 第一次发奖写权益时抛错
    store.failGrants = 1;
    const first = await verifyAndGrantOrder(db, order.orderNo);
    assert.equal(first.state, 'paid', '支付状态必须已确认');
    assert.equal(first.granted, false);

    const failed = store.purchases[0];
    assert.ok(failed);
    assert.equal(failed?.status, 'paid', '支付状态不回滚');
    assert.equal(failed?.grantState, 'failed', '发放状态单独记录为 failed');
    assert.ok(failed?.grantError);
    assert.ok(failed?.grantNextRetryAt, '必须安排退避重试时间');
    assert.equal(store.entitlements.length, 0);

    // 补偿扫描（模拟定时器 / 用户重新进入页面）
    const future = new Date(Date.now() + 10 * 60 * 1000);
    const retry = await retryPendingOrderGrants(db, { now: future });
    assert.equal(retry.granted, 1);

    const fixed = store.purchases[0];
    assert.equal(fixed?.grantState, 'success');
    assert.equal(fixed?.grantAttempts, 2);
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.grants.length, 1);
  });
});

test('幂等4：已发放订单再次处理不增加会员天数', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month' });
    await grantOrderVip(db, order.orderNo);
    const before = store.entitlements[0]?.expiresAt as Date;

    const again = await grantOrderVip(db, order.orderNo);
    const viaVerify = await verifyAndGrantOrder(db, order.orderNo);

    assert.equal(again.alreadyGranted, true);
    assert.equal(viaVerify.alreadyGranted, true);
    assert.equal(store.entitlements.length, 1);
    assert.equal((store.entitlements[0]?.expiresAt as Date).getTime(), before.getTime());
  });
});

test('幂等5：未支付订单不得发放权益（直接调用发奖入口也拒绝）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (_app, db) => {
    const { order } = await createVipOrder(db, { userId: 'user-1', productId: 'vip_year' });
    const outcome = await grantOrderVip(db, order.orderNo);
    assert.equal(outcome.granted, false);
    assert.equal(outcome.error, 'ORDER_NOT_PAID');
    assert.equal(store.entitlements.length, 0);
  });
});

test('幂等6：服务重启后未完成的发奖任务仍能恢复', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');

  // 第一次进程：支付成功但发奖失败，任务停在 failed
  await withStore(store, async (_app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_year' });
    const row = store.purchases.find((p) => p.orderNo === order.orderNo);
    assert.ok(row);
    row.status = 'created';
    row.grantState = 'none';
    store.failGrants = 1;
    await verifyAndGrantOrder(db, order.orderNo);
    assert.equal(store.purchases[0]?.grantState, 'failed');
  });
  assert.equal(store.entitlements.length, 0);

  // 第二次进程：全新的 app / prisma 实例，读取同一个"数据库"
  const fake = makePrisma(store);
  __setPrismaForTest(fake);
  setPaymentOpsFactoryForTest(() => makeMemoryPaymentOps(store));
  installWxpay(store);
  installWechat();
  const app2 = await buildApp();
  try {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const result = await retryPendingOrderGrants(fake as unknown as InviteTxClient, { now: future });
    assert.equal(result.granted, 1);
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.purchases[0]?.grantState, 'success');
  } finally {
    await app2.close();
    resetInjections();
  }
});

test('幂等7：支付成功但推送丢失时，用户主动查询仍能补齐权益', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: 'vip_week', code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;
    // 没有任何推送，用户支付后重新进入页面 → 主动查单
    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${orderNo}`,
      headers: auth(app, 'user-1'),
    });
    assert.equal(res.json().granted, true);
    assert.equal(store.entitlements.length, 1);
    assert.equal(store.grants.length, 1);
  });
});

/* =============================== 后台与工具 =============================== */

test('后台1：管理员可查询订单，含商品、金额、支付与发放状态', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  await withStore(store, async (app, db) => {
    const order = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month' });
    await grantOrderVip(db, order.orderNo);

    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?status=paid',
      headers: adminAuth(app),
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 1);
    const item = body.items[0];
    assert.equal(item.orderNo, order.orderNo);
    assert.equal(item.productId, 'vip_month');
    assert.equal(item.productName, '会员月卡');
    assert.equal(item.amount, '9.90');
    assert.equal(item.vipDays, 30);
    assert.equal(item.status, 'paid');
    assert.equal(item.grantState, 'success');
    assert.ok(item.paidAt);
  });
});

test('后台2：普通用户令牌不能访问订单后台（403），游客 401', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  await withStore(store, async (app) => {
    const asUser = await app.inject({
      method: 'GET',
      url: '/api/admin/orders',
      headers: auth(app, 'user-1'),
    });
    assert.equal(asUser.statusCode, 403);

    const anon = await app.inject({ method: 'GET', url: '/api/admin/orders' });
    assert.equal(anon.statusCode, 401);
  });
});

test('工具1：订单号符合微信要求（8–32 位，仅数字字母与 _-|*@）', () => {
  const orderNo = generateOrderNo(new Date('2026-11-13T02:00:00.000Z'));
  assert.match(orderNo, /^[0-9A-Za-z_-]{8,32}$/);
  assert.ok(!orderNo.startsWith('_'));
  assert.equal(orderNo.length, 24);
  assert.ok(orderNo.startsWith('PM20261113020000'));
});

test('工具2：无法识别或字段缺失的推送被忽略（返回 null，不触发任何业务）', () => {
  assert.equal(parseGoodsDeliverNotify(null), null);
  assert.equal(parseGoodsDeliverNotify({ Event: 'other_event', OutTradeNo: 'X' }), null);
  assert.equal(parseGoodsDeliverNotify({ Event: 'xpay_goods_deliver_notify' }), null);
  assert.equal(parseGoodsDeliverNotify({ Event: 'xpay_goods_deliver_notify', OutTradeNo: 'PM12345678' })?.outTradeNo, 'PM12345678');
});

/* =============================== 内部体验商品（vip_test_1d） =============================== */

const TEST_PRODUCT_ID = 'vip_test_1d';

test('体验1：商品配置正确（100 分 / 1 天），且不进入公开商品列表', async () => {
  const product = findVipProduct(TEST_PRODUCT_ID);
  assert.ok(product);
  assert.equal(product?.name, '体验会员（测试）');
  assert.equal(product?.priceFen, 100);
  assert.equal(product?.days, 1);
  assert.equal(product?.status, 'on');
  assert.equal(product?.audience, 'internal');
  assert.equal(formatPriceFen(100), '1');

  // 正式三档商品与价格不受影响
  assert.equal(findVipProduct('vip_week')?.priceFen, 390);
  assert.equal(findVipProduct('vip_month')?.priceFen, 990);
  assert.equal(findVipProduct('vip_year')?.priceFen, 4990);

  const store = createStore();
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app) => {
    // 即便当前账号是白名单，也不允许测试商品混进正式列表
    const res = await app.inject({
      method: 'GET',
      url: '/api/public/membership/products',
      headers: auth(app, 'user-1'),
    });
    const ids = res.json().products.map((p: { productId: string }) => p.productId);
    assert.deepEqual(ids, ['vip_week', 'vip_month', 'vip_year']);
    assert.ok(!ids.includes(TEST_PRODUCT_ID));
  });
});

test('体验2：体验入口只对白名单账号下发（普通账号 testProduct 为 null）', async () => {
  const store = createStore();
  addUser(store, 'user-1');
  addUser(store, 'user-2');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app) => {
    const mine = await app.inject({
      method: 'GET',
      url: '/api/public/membership/status',
      headers: auth(app, 'user-1'),
    });
    const mineBody = mine.json();
    assert.equal(mineBody.isTestBuyer, true);
    assert.equal(mineBody.testProduct.productId, TEST_PRODUCT_ID);
    assert.equal(mineBody.testProduct.priceText, '1');
    assert.equal(mineBody.testProduct.days, 1);

    const other = await app.inject({
      method: 'GET',
      url: '/api/public/membership/status',
      headers: auth(app, 'user-2'),
    });
    const otherBody = other.json();
    assert.equal(otherBody.isTestBuyer, false);
    assert.equal(otherBody.testProduct, null);
  });
});

test('体验3：白名单账号可下单，金额 1.00 元、1 天，signData 价格取服务端 100 分', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: TEST_PRODUCT_ID, code: 'code-1' },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.order.productId, TEST_PRODUCT_ID);
    assert.equal(body.order.amount, '1.00');
    assert.equal(body.order.vipDays, 1);

    const signData = JSON.parse(body.pay.signData) as { productId: string; goodsPrice: number; env: number };
    assert.equal(signData.productId, TEST_PRODUCT_ID);
    assert.equal(signData.goodsPrice, 100, 'goodsPrice 必须是 100 分，与微信后台一致');
    assert.equal(signData.env, 0, '现网商品必须用 env=0');
    assert.equal(store.purchases.length, 1);
  });
});

test('体验4：非白名单账号直接调下单接口被拒绝（403），不落单不下发支付参数', async () => {
  const store = createStore();
  addUser(store, 'user-2', 'openid-user-2');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-2'),
      payload: { productId: TEST_PRODUCT_ID, code: 'code-1' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().code, 'PRODUCT_NOT_PURCHASABLE');
    assert.equal(store.purchases.length, 0);
    assert.equal(store.entitlements.length, 0);
  });
});

test('体验5：白名单为空时任何人都不能购买体验商品', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  __setInternalTestUsersForTest([]);
  await withStore(store, async (app) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: TEST_PRODUCT_ID, code: 'code-1' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(store.purchases.length, 0);

    // 白名单为空时状态接口也不下发入口
    const status = await app.inject({
      method: 'GET',
      url: '/api/public/membership/status',
      headers: auth(app, 'user-1'),
    });
    assert.equal(status.json().testProduct, null);
  });
});

test('体验6：支付成功后只发放 1 天会员（不与正式商品混算）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app, db) => {
    const paidAt = new Date('2026-11-13T02:00:00.000Z');
    const order = await createPaidOrderFixture(store, db, {
      userId: 'user-1',
      productId: TEST_PRODUCT_ID,
      paidAt,
    });
    assert.equal(order.vipDays, 1, '订单快照天数必须是 1 天');

    const outcome = await grantOrderVip(db, order.orderNo, { now: paidAt });
    assert.equal(outcome.granted, true);
    const row = store.entitlements[0];
    assert.ok(row);
    assert.equal((row.expiresAt as Date).getTime(), paidAt.getTime() + 1 * DAY_MS);
    assert.equal(row.source, 'payment');

    // 通过接口查单：paid + 已发放
    const res = await app.inject({
      method: 'GET',
      url: `/api/public/orders/${order.orderNo}`,
      headers: auth(app, 'user-1'),
    });
    assert.equal(res.json().paymentState, 'paid');
    assert.equal(res.json().granted, true);
  });
});

test('体验7：同一订单重复推送不重复发放（仍只加 1 天）', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app, db) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/public/orders',
      headers: auth(app, 'user-1'),
      payload: { productId: TEST_PRODUCT_ID, code: 'code-1' },
    });
    const orderNo = created.json().order.orderNo;

    const notify = {
      Event: 'xpay_goods_deliver_notify',
      OpenId: 'openid-user-1',
      OutTradeNo: orderNo,
      Env: 0,
      GoodsInfo: { ProductId: TEST_PRODUCT_ID, Quantity: 1, OrigPrice: 100, ActualPrice: 100 },
      WeChatPayInfo: { TransactionId: 'wxpay-txn-1', PaidTime: Math.floor(Date.now() / 1000) },
    };

    const first = await app.inject({ method: 'POST', url: '/api/public/wxpay/notify', payload: notify });
    const second = await app.inject({ method: 'POST', url: '/api/public/wxpay/notify', payload: notify });
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);

    assert.equal(store.grants.filter((g) => g.relatedRecordId === orderNo).length, 1);
    assert.equal(store.entitlements.length, 1);

    // 直接再跑一次发奖：幂等快路径返回 alreadyGranted，不再增加天数
    const again = await grantOrderVip(db, orderNo, { now: new Date() });
    assert.equal(again.alreadyGranted, true);
    assert.equal(store.entitlements.length, 1);
  });
});

test('体验8：后台订单列表区分并可按类型筛选体验订单', async () => {
  const store = createStore();
  addUser(store, 'user-1', 'openid-user-1');
  __setInternalTestUsersForTest(['user-1']);
  await withStore(store, async (app, db) => {
    const formal = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: 'vip_month' });
    const test = await createPaidOrderFixture(store, db, { userId: 'user-1', productId: TEST_PRODUCT_ID });

    const all = await app.inject({ method: 'GET', url: '/api/admin/orders', headers: adminAuth(app) });
    const allItems = all.json().items as Array<{ orderNo: string; productType: string }>;
    assert.equal(allItems.length, 2);
    assert.equal(allItems.find((i) => i.orderNo === test.orderNo)?.productType, 'test');
    assert.equal(allItems.find((i) => i.orderNo === formal.orderNo)?.productType, 'formal');

    const onlyTest = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?productType=test',
      headers: adminAuth(app),
    });
    const testBody = onlyTest.json();
    assert.equal(testBody.total, 1);
    assert.equal(testBody.items[0].orderNo, test.orderNo);

    const onlyFormal = await app.inject({
      method: 'GET',
      url: '/api/admin/orders?productType=formal',
      headers: adminAuth(app),
    });
    assert.equal(onlyFormal.json().total, 1);
    assert.equal(onlyFormal.json().items[0].orderNo, formal.orderNo);
  });
});

test('体验9：白名单环境变量解析（逗号/空格/分号分隔、去重去空）', () => {
  assert.deepEqual(parseTestUserIds('u1,u2'), ['u1', 'u2']);
  assert.deepEqual(parseTestUserIds(' u1 , ,u2;u3 u4 '), ['u1', 'u2', 'u3', 'u4']);
  assert.deepEqual(parseTestUserIds('u1,u1'), ['u1']);
  assert.deepEqual(parseTestUserIds(undefined), []);
  assert.deepEqual(parseTestUserIds(''), []);
});

