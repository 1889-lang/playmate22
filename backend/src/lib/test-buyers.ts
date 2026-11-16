/**
 * 内部测试账号白名单（体验会员商品 vip_test_1d 专用）
 *
 * 规则：
 *   - 账号列表只来自环境变量 WECHAT_VPAY_TEST_USER_IDS（逗号分隔的内部 user id），
 *     代码里不写死任何账号，避免"测试开后门"被带上线
 *   - 未配置时白名单为空：任何人（包括管理员）都不能购买体验会员商品
 *   - 只做「能不能买内部商品」的授权判断，不影响正式会员商品、会员权益与邀请奖励
 *
 * 安全边界：
 *   - 这里判断的是本地 users.id（JWT sub），微信 openid 不参与，避免 openid 泄露即开洞
 *   - 校验发生在服务端下单链路内部，客户端无法通过参数声称自己是测试账号
 */

import { env } from '../config/env.js';

let testUserOverride: ReadonlySet<string> | null = null;

/** 解析逗号/空格分隔的白名单，去重并丢弃空串 */
export function parseTestUserIds(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const parts = raw
    .split(/[,;\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return Array.from(new Set(parts));
}

/** 当前生效的白名单（环境变量解析 + 测试注入覆盖） */
export function internalTestUserIds(): ReadonlySet<string> {
  if (testUserOverride) return testUserOverride;
  return new Set(parseTestUserIds(env.WECHAT_VPAY_TEST_USER_IDS));
}

/** 是否为授权的内部测试账号 */
export function isInternalTestUser(userId: string | null | undefined): boolean {
  if (!userId) return false;
  return internalTestUserIds().has(userId);
}

/**
 * 仅供自动化测试注入白名单；传 null 恢复读取环境变量。
 * 生产代码不得调用。
 */
export function __setInternalTestUsersForTest(userIds: string[] | null): void {
  testUserOverride = userIds ? new Set(userIds) : null;
}
