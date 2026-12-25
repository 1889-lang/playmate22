/**
 * 活动收费配置与参与权限（唯一口径）
 *
 * 三层职责：
 *   1. 纯函数层 evaluateActivityAccess：不依赖数据库，可独立单测
 *   2. 数据层 readActivityPricing / writeActivityPricing / appendAdminAudit：
 *      只读写 activities.pricing_* 与 admin_audit_logs，字段极少，故意收敛在一处
 *   3. 路由层只调用以上两者，不允许各自写一套判断
 *
 * 业务规则（产品定稿）：
 *   - 未审核通过（reviewStatus !== 'approved'）→ 任何人不可参与
 *   - free  → 会员/非会员均可参与
 *   - vip   → 需要有效会员
 *   - theme → 需要该主题的单主题权益；**会员不能替代购买**，也不自动解锁
 *   - pricingType 为 NULL（历史数据待配置）→ 按 vip 兜底：非会员不可参与，
 *     公众号/后台明确标注「待配置」，绝不当免费开放
 *   - Activity.isVip 不参与任何判断（收费只看 pricing_type）
 */

import type { PrismaClient } from '@prisma/client';
import {
  EMPTY_ENTITLEMENTS,
  loadEffectiveEntitlements,
  type EffectiveEntitlements,
} from './entitlement.js';

export type ActivityPricingType = 'free' | 'vip' | 'theme';

export const ACTIVITY_PRICING_TYPES: readonly ActivityPricingType[] = ['free', 'vip', 'theme'];

/** 稳定错误码：小程序按 code 决定展示「开通会员」还是「购买主题」 */
export const ACCESS_CODE = {
  NOT_AVAILABLE: 'ACTIVITY_NOT_AVAILABLE',
  MEMBERSHIP_REQUIRED: 'MEMBERSHIP_REQUIRED',
  THEME_PURCHASE_REQUIRED: 'THEME_PURCHASE_REQUIRED',
} as const;

export type ActivityAccessCode = (typeof ACCESS_CODE)[keyof typeof ACCESS_CODE];

export interface ActivityAccessSubject {
  id: string;
  reviewStatus: string;
  pricingType?: string | null;
  pricingThemeId?: string | null;
}

export interface ActivityAccessResult {
  allowed: boolean;
  /** 实际生效的收费口径（null 已按 vip 折算） */
  pricingType: ActivityPricingType;
  /** 数据库里是否已显式配置收费方式（false = 历史数据待配置） */
  pricingConfigured: boolean;
  /** theme 类型对应的主题 ID */
  themeId: string | null;
  /** 拒绝原因码；allowed=true 时为 null */
  code: ActivityAccessCode | null;
  /** 直接可展示给用户的中文说明 */
  message: string;
}

/** 把数据库里的值规范化为三选一；非法值按 null（待配置）处理 */
export function normalizePricingType(value: unknown): ActivityPricingType | null {
  if (value === 'free' || value === 'vip' || value === 'theme') return value;
  return null;
}

/** 待配置按 vip 兜底（非会员不可参与，绝不当免费） */
export function effectivePricingType(value: unknown): ActivityPricingType {
  return normalizePricingType(value) ?? 'vip';
}

export function pricingLabel(pricingType: ActivityPricingType | null): string {
  if (pricingType === 'free') return '免费开放';
  if (pricingType === 'vip') return '会员专享';
  if (pricingType === 'theme') return '付费主题';
  return '待配置';
}

/**
 * 参与权限判定（纯函数）。
 * entitlements 由调用方通过 loadEffectiveEntitlements 读取，本函数不查库。
 */
export function evaluateActivityAccess(
  activity: ActivityAccessSubject,
  entitlements: EffectiveEntitlements,
): ActivityAccessResult {
  const configuredType = normalizePricingType(activity.pricingType);
  const pricingType = effectivePricingType(activity.pricingType);
  const themeId = activity.pricingThemeId ? String(activity.pricingThemeId) : null;
  const pricingConfigured = configuredType !== null;

  if (activity.reviewStatus !== 'approved') {
    return {
      allowed: false,
      pricingType,
      pricingConfigured,
      themeId,
      code: ACCESS_CODE.NOT_AVAILABLE,
      message: '活动未通过安全审核，暂不能参与',
    };
  }

  if (pricingType === 'free') {
    return {
      allowed: true,
      pricingType,
      pricingConfigured,
      themeId,
      code: null,
      message: '免费活动，可直接参与',
    };
  }

  if (pricingType === 'vip') {
    if (entitlements.hasMembership) {
      return {
        allowed: true,
        pricingType,
        pricingConfigured,
        themeId,
        code: null,
        message: pricingConfigured ? '会员活动，已开通会员' : '收费方式待配置，当前仅会员可参与',
      };
    }
    return {
      allowed: false,
      pricingType,
      pricingConfigured,
      themeId,
      code: ACCESS_CODE.MEMBERSHIP_REQUIRED,
      message: pricingConfigured
        ? '该活动为会员专享，开通会员后可参与'
        : '该活动收费方式待配置，当前仅会员可参与',
    };
  }

  // theme：必须持有该主题的单主题权益；会员身份不能替代购买
  if (!themeId) {
    return {
      allowed: false,
      pricingType,
      pricingConfigured,
      themeId: null,
      code: ACCESS_CODE.THEME_PURCHASE_REQUIRED,
      message: '该活动收费方式配置不完整，暂不能参与',
    };
  }
  if (entitlements.unlockedThemeIds.has(themeId)) {
    return {
      allowed: true,
      pricingType,
      pricingConfigured,
      themeId,
      code: null,
      message: '已购买该主题，可直接参与',
    };
  }
  return {
    allowed: false,
    pricingType,
    pricingConfigured,
    themeId,
    code: ACCESS_CODE.THEME_PURCHASE_REQUIRED,
    message: '该活动属于付费主题，需单独购买该主题后参与（会员不包含主题权益）',
  };
}

/**
 * 查询 + 判定（路由层唯一入口）：读活动收费配置与用户权益后给出结论。
 * userId 为空表示游客（只享有 free 活动）。
 */
export async function checkActivityAccess(
  prisma: PrismaClient,
  userId: string | null,
  activityId: string,
  reviewStatus: string,
): Promise<ActivityAccessResult> {
  const pricing = await readActivityPricing(prisma, activityId);
  const entitlements = userId
    ? await loadEffectiveEntitlements(
      prisma as unknown as Parameters<typeof loadEffectiveEntitlements>[0],
      userId,
    )
    : EMPTY_ENTITLEMENTS;
  return evaluateActivityAccess(
    {
      id: activityId,
      reviewStatus,
      pricingType: pricing?.pricingType ?? null,
      pricingThemeId: pricing?.pricingThemeId ?? null,
    },
    entitlements,
  );
}

/* ------------------------------------------------------------------ *
 * 数据层：activities.pricing_* 与 admin_audit_logs
 *
 * 说明：本地 node_modules 里的 Prisma Client 生成物尚未包含本次新增字段
 * （`prisma generate` 在受保护环境被拦截），因此这里通过窄接口断言访问，
 * 运行时字段与 prisma/schema.prisma 完全一致；部署前需重新 generate。
 * ------------------------------------------------------------------ */

export interface ActivityPricingSnapshot {
  pricingType: ActivityPricingType | null;
  pricingThemeId: string | null;
  pricingUpdatedAt: Date | null;
}

interface LooseActivityDelegate {
  findUnique(args: {
    where: { id: string };
    select: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null>;
  update(args: {
    where: { id: string };
    data: Record<string, unknown>;
  }): Promise<Record<string, unknown>>;
}

interface LooseAuditDelegate {
  create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
}

function activityDelegate(prisma: PrismaClient): LooseActivityDelegate {
  return (prisma as unknown as { activity: LooseActivityDelegate }).activity;
}

function auditDelegate(prisma: PrismaClient): LooseAuditDelegate {
  return (prisma as unknown as { adminAuditLog: LooseAuditDelegate }).adminAuditLog;
}

const PRICING_SELECT = {
  id: true,
  pricingType: true,
  pricingThemeId: true,
  pricingUpdatedAt: true,
} as const;

function mapSnapshot(row: Record<string, unknown> | null): ActivityPricingSnapshot {
  return {
    pricingType: normalizePricingType(row?.pricingType),
    pricingThemeId: row?.pricingThemeId ? String(row.pricingThemeId) : null,
    pricingUpdatedAt: row?.pricingUpdatedAt instanceof Date ? row.pricingUpdatedAt : null,
  };
}

/** 读取单条活动的收费配置；活动不存在返回 null */
export async function readActivityPricing(
  prisma: PrismaClient,
  activityId: string,
): Promise<ActivityPricingSnapshot | null> {
  const row = await activityDelegate(prisma).findUnique({
    where: { id: activityId },
    select: PRICING_SELECT,
  });
  if (!row) return null;
  return mapSnapshot(row);
}

/** 批量读取收费配置（列表页一次查完，避免 N 次单条查询） */
export async function readPricingMap(
  prisma: PrismaClient,
  activityIds: readonly string[],
): Promise<Map<string, ActivityPricingSnapshot>> {
  const out = new Map<string, ActivityPricingSnapshot>();
  if (activityIds.length === 0) return out;
  const rows = await (
    prisma as unknown as {
      activity: {
        findMany(args: {
          where: { id: { in: string[] } };
          select: Record<string, unknown>;
        }): Promise<Array<Record<string, unknown>>>;
      };
    }
  ).activity.findMany({
    where: { id: { in: activityIds.slice() } },
    select: PRICING_SELECT,
  });
  for (const row of rows) {
    if (!row || !row.id) continue;
    out.set(String(row.id), mapSnapshot(row));
  }
  return out;
}

/** 写入收费配置（仅这三个字段，绝不触碰 review_status 等内容/审核字段） */
export async function writeActivityPricing(
  prisma: PrismaClient,
  activityId: string,
  pricingType: ActivityPricingType,
  pricingThemeId: string | null,
): Promise<ActivityPricingSnapshot> {
  const row = await activityDelegate(prisma).update({
    where: { id: activityId },
    data: {
      pricingType,
      pricingThemeId,
      pricingUpdatedAt: new Date(),
    },
  });
  return mapSnapshot(row);
}

export interface AdminAuditEntry {
  adminId: string;
  action: string;
  targetType: string;
  targetId: string;
  before: unknown;
  after: unknown;
}

/** 追加一条后台操作审计日志（操作人 / 时间 / 前后值） */
export async function appendAdminAudit(
  prisma: PrismaClient,
  entry: AdminAuditEntry,
): Promise<void> {
  await auditDelegate(prisma).create({
    data: {
      adminId: entry.adminId,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      beforeValue: entry.before ?? {},
      afterValue: entry.after ?? {},
    },
  });
}
