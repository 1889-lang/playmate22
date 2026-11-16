/**
 * 虚拟支付查单错误码映射测试
 *
 * 背景：wxpay.ts 曾经出现「注释写 268490009、判断写 268490003」的不一致，
 * 结果是「session_key 已过期」永远走不到专门分支，被当成普通查询失败。
 * 本文件按官方错误码表锁定语义，防止再次写反：
 *
 *   268490003 签名错误                     → 502 PAY_SIGN_INVALID（我方故障，需告警）
 *   268490009 session_key 不存在或已过期    → 401 WECHAT_SESSION_EXPIRED（用户需重新进入页面）
 *   其它                                   → 502 WECHAT_PAY_QUERY_FAILED（不臆测含义）
 *
 * 策略：注入配置与 access_token 替身，只把 fetch 换成固定响应，
 * 真正被测的是 queryVirtualOrder 内部的错误码分支，不触网、不连库。
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../src/lib/errors.js';
import {
  __setWxpayForTest,
  queryVirtualOrder,
  VPAY_ERR_SESSION_KEY_EXPIRED,
  VPAY_ERR_SIGN_INVALID,
} from '../src/lib/wxpay.js';

const originalFetch = globalThis.fetch;

/** 让查单 HTTP 调用返回固定 JSON（不影响 token，token 已用替身注入） */
function stubFetch(payload: unknown): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
}

function installVpay(): void {
  __setWxpayForTest({
    config: { ok: true, config: { offerId: 'offer-test', appKey: 'app-key-test', env: 0 } },
    accessToken: async () => 'test-access-token',
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  __setWxpayForTest(null);
});

/** 断言抛出 AppError 且状态码 / code 符合预期 */
async function expectAppError(payload: unknown): Promise<AppError> {
  installVpay();
  stubFetch(payload);
  try {
    await queryVirtualOrder({ openid: 'openid-user-1', env: 0, orderId: 'PM-ORDER-1' });
  } catch (error) {
    assert.ok(error instanceof AppError, '应抛出 AppError');
    return error;
  }
  assert.fail('未抛出预期的 AppError');
}

test('错误码1：常量值与官方错误码表一致（防止再次写反）', () => {
  assert.equal(VPAY_ERR_SIGN_INVALID, 268490003);
  assert.equal(VPAY_ERR_SESSION_KEY_EXPIRED, 268490009);
});

test('错误码2：268490009（session_key 过期）返回 401 WECHAT_SESSION_EXPIRED', async () => {
  const error = await expectAppError({ errcode: VPAY_ERR_SESSION_KEY_EXPIRED, errmsg: 'session_key expired' });
  assert.equal(error.statusCode, 401);
  assert.equal(error.code, 'WECHAT_SESSION_EXPIRED');
  assert.deepEqual(error.details, { errcode: 268490009 });
});

test('错误码3：268490003（签名错误）返回 502 PAY_SIGN_INVALID', async () => {
  const error = await expectAppError({ errcode: VPAY_ERR_SIGN_INVALID, errmsg: 'pay_sig invalid' });
  assert.equal(error.statusCode, 502);
  assert.equal(error.code, 'PAY_SIGN_INVALID');
  assert.deepEqual(error.details, { errcode: 268490003 });
});

test('错误码4：其它未收录错误码归为 502 WECHAT_PAY_QUERY_FAILED（不猜测含义）', async () => {
  const error = await expectAppError({ errcode: 268490001, errmsg: 'openid error' });
  assert.equal(error.statusCode, 502);
  assert.equal(error.code, 'WECHAT_PAY_QUERY_FAILED');
  assert.deepEqual(error.details, { errcode: 268490001 });
});

test('错误码5：errcode=0 时正常解析订单，不会被误判为错误', async () => {
  installVpay();
  stubFetch({
    errcode: 0,
    order: {
      order_id: 'PM-ORDER-1',
      status: 2,
      order_fee: 100,
      paid_fee: 100,
      paid_time: 1_760_000_000,
      wx_order_id: 'wx-order-1',
      wxpay_order_id: 'wxpay-order-1',
      channel_order_id: 'channel-1',
      order_type: 0,
      env_type: 0,
    },
  });

  const info = await queryVirtualOrder({ openid: 'openid-user-1', env: 0, orderId: 'PM-ORDER-1' });
  assert.equal(info.orderId, 'PM-ORDER-1');
  assert.equal(info.status, 2);
  assert.equal(info.orderFee, 100);
  assert.equal(info.paidTime, 1_760_000_000);
});
