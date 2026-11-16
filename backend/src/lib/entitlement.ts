/**
 * 用户权益判断（T3）
 *
 * 分层设计：
 *   - 纯函数层（isEntitlementEffective / evaluateEntitlements / isThemeUnlocked）：
 *     不依赖数据库，可用真实 Date 对象直接单元测试
 *   - 查询层（loadEffectiveEntitlements）：只做数据库读取，判断全部交给纯函数
 *
 * 业务规则（与 schema.prisma 注释一致）：
 *   - 有效权益：status='active' 且 startsAt<=now 且 (expiresAt 为空或 expiresAt>now)
 *   - 有效会员（type='membership'）解锁全部 isPaid=true 且 status='published' 的主题
 *   - 有效单主题权益（type='theme'）只解锁其 themeId；expiresAt 为空表示永久
 *   - 会员与单主题权益取并集；单主题永久权益独立存在，不因会员过期失效
 *   - isPaid=false 的已发布主题始终解锁，不要求登录
 *   - Theme.isPaid 是收费与否的唯一依据；Activity.isVip 不参与判断
 */

export interface EntitlementLike {
  type: 'membership' | 'theme';
  /** 单主题权益对应主题；会员权益为空 */
  themeId?: string | null;
  status: string;
  startsAt: Date;
  expiresAt: Date | null;
}

export interface EffectiveEntitlements {
  /** 是否持有有效会员 */
  hasMembership: boolean;
  /** 有效单主题权益覆盖的主题 ID 集合 */
  unlockedThemeIds: Set<string>;
}

/** 游客或无任何有效权益时的空结果 */
export const EMPTY_ENTITLEMENTS: EffectiveEntitlements = {
  hasMembership: false,
  unlockedThemeIds: new Set<string>(),
};

/** 权益是否在 now 时刻有效；revoked / 未生效 / 已过期一律无效 */
export function isEntitlementEffective(
  entitlement: EntitlementLike,
  now: Date,
): boolean {
  if (entitlement.status !== 'active') return false;
  if (entitlement.startsAt.getTime() > now.getTime()) return false;
  if (entitlement.expiresAt && entitlement.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

/** 汇总权益：会员与单主题取并集，只保留有效项 */
export function evaluateEntitlements(
  entitlements: readonly EntitlementLike[],
  now: Date,
): EffectiveEntitlements {
  let hasMembership = false;
  const unlockedThemeIds = new Set<string>();
  for (const item of entitlements) {
    if (!isEntitlementEffective(item, now)) continue;
    if (item.type === 'membership') {
      hasMembership = true;
    } else if (item.type === 'theme' && item.themeId) {
      unlockedThemeIds.add(item.themeId);
    }
  }
  return { hasMembership, unlockedThemeIds };
}

export interface ThemeVisibilityLike {
  id: string;
  isPaid: boolean;
  status: string;
}

/**
 * 主题对当前用户是否解锁：
 *   - 免费主题始终解锁（调用方只对 published 主题调用本函数）
 *   - 付费主题：须已发布，且（有效会员 或 持有该主题有效权益）
 *   - offline 的付费主题对任何人都不解锁（同样不通过公开接口露出）
 */
export function isThemeUnlocked(
  theme: ThemeVisibilityLike,
  entitlements: EffectiveEntitlements,
): boolean {
  if (!theme.isPaid) return true;
  if (theme.status !== 'published') return false;
  return entitlements.hasMembership || entitlements.unlockedThemeIds.has(theme.id);
}

/** 从数据库读取用户权益并汇总（只查询真实存在的字段，不虚构） */
export async function loadEffectiveEntitlements(
  prisma: {
    userEntitlement: {
      findMany: (args: {
        where: { userId: string };
        select: { type: true; themeId: true; status: true; startsAt: true; expiresAt: true };
      }) => Promise<EntitlementLike[]>;
    };
  },
  userId: string,
  now: Date = new Date(),
): Promise<EffectiveEntitlements> {
  const rows = await prisma.userEntitlement.findMany({
    where: { userId },
    select: { type: true, themeId: true, status: true, startsAt: true, expiresAt: true },
  });
  return evaluateEntitlements(rows, now);
}

/**
 * 从 optionalUser 之后的 request.user 提取用户 ID。
 * 游客（未带令牌）返回 null；管理员令牌已被 optionalUser 以 403 拒绝，不会走到这里。
 * 身份只取 JWT sub，绝不接受任何前端传入的 userId。
 */
export function getUserIdFromRequest(user: unknown): string | null {
  const payload = user as { typ?: string; sub?: unknown } | undefined;
  if (payload && payload.typ === 'user' && typeof payload.sub === 'string' && payload.sub) {
    return payload.sub;
  }
  return null;
}
