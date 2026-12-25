import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, NotFoundError } from '../../lib/errors.js';
import {
  EMPTY_ENTITLEMENTS,
  getUserIdFromRequest,
  loadEffectiveEntitlements,
} from '../../lib/entitlement.js';
import {
  evaluateActivityAccess,
  pricingLabel,
  readActivityPricing,
  readPricingMap,
} from '../../lib/activity-pricing.js';

interface ListQuery {
  page?: number;
  pageSize?: number;
  ageRange?: string;
  category?: string;
}

/**
 * GET /api/public/activities
 * 小程序侧只读接口：仅返回审核通过（approved）的活动。
 *
 * 收费状态随列表一起返回（pricingType / pricingLabel），前端据此展示角标；
 * 真正的参与权限**只在服务端**判定（详情、凭证签发、打卡三处统一调用
 * evaluateActivityAccess），前端缓存不构成任何放行依据。
 */
export async function publicActivityRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: ListQuery }>(
    '/activities',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            page: { type: 'integer', minimum: 1, default: 1 },
            pageSize: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
            ageRange: { type: 'string', maxLength: 32 },
            category: { type: 'string', maxLength: 32 },
          },
        },
      },
    },
    async (request) => {
      const prisma = getPrisma();
      const page = request.query.page ?? 1;
      const pageSize = request.query.pageSize ?? 20;

      const where = {
        reviewStatus: 'approved' as const,
        ...(request.query.ageRange ? { ageRange: request.query.ageRange } : {}),
        ...(request.query.category ? { category: request.query.category } : {}),
      };

      const [rows, total] = await Promise.all([
        prisma.activity.findMany({
          where,
          orderBy: { id: 'asc' },
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: {
            id: true,
            title: true,
            subtitle: true,
            ageRange: true,
            category: true,
            duration: true,
            coverImage: true,
            accentColor: true,
          },
        }),
        prisma.activity.count({ where }),
      ]);

      // 收费配置单独批量读取后合并（列表查询保持白名单不变）
      const pricingMap = await readPricingMap(
        prisma,
        rows.map((row) => row.id),
      );
      const items = rows.map((row) => {
        const pricing = pricingMap.get(row.id);
        return {
          ...row,
          pricingType: pricing?.pricingType ?? null,
          pricingThemeId: pricing?.pricingThemeId ?? null,
          pricingLabel: pricingLabel(pricing?.pricingType ?? null),
        };
      });

      return { items, total, page, pageSize };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/activities/:id',
    {
      preHandler: [app.optionalUser],
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 16 } },
        },
      },
    },
    async (request) => {
      const prisma = getPrisma();
      const activityId = request.params.id;

      // 0) 最小校验（只查 id + reviewStatus）：未审核/不存在统一 404
      const meta = await prisma.activity.findUnique({
        where: { id: activityId },
        select: { id: true, reviewStatus: true },
      });
      if (!meta || meta.reviewStatus !== 'approved') {
        throw new NotFoundError('活动不存在');
      }

      // 1) 收费配置 + 当前用户权益 → 统一权限判定
      const pricing = await readActivityPricing(prisma, activityId);
      const userId = getUserIdFromRequest(request.user);
      const entitlements = userId
        ? await loadEffectiveEntitlements(prisma, userId)
        : EMPTY_ENTITLEMENTS;

      // 1a) 付费主题活动的绑定主题必须仍然存在且已发布：
      //     主题被下架/删除后该活动整体不再对外开放（等同未配置，避免脏配置泄露内容）；
      //     该检查优先于权益判定：脏配置统一 404，而不是把「无权购买」暴露成 403
      const pricingType = pricing?.pricingType ?? null;
      const pricingThemeId = pricing?.pricingThemeId ?? null;
      if (pricingType === 'theme' && pricingThemeId) {
        const boundTheme = await prisma.theme.findUnique({
          where: { id: pricingThemeId },
          select: { status: true },
        });
        if (!boundTheme || boundTheme.status !== 'published') {
          throw new NotFoundError('活动不存在');
        }
      }

      const access = evaluateActivityAccess(
        {
          id: activityId,
          reviewStatus: meta.reviewStatus,
          pricingType,
          pricingThemeId,
        },
        entitlements,
      );
      if (!access.allowed && access.code) {
        throw new AppError(403, access.code, access.message);
      }

      // 2) 权限通过后才查询完整内容（未解锁用户永远不会触发这次查询）
      //    完整字段白名单：业务字段全量，审计字段一律不返回
      const activity = await prisma.activity.findUnique({
        where: { id: activityId },
        select: ACTIVITY_FULL_SELECT,
      });
      if (!activity) throw new NotFoundError('活动不存在');

      return {
        activity: {
          ...activity,
          pricingType: access.pricingType,
          pricingThemeId: access.themeId,
          pricingConfigured: access.pricingConfigured,
          pricingLabel: pricingLabel(access.pricingType),
          access: { allowed: true, code: null },
        },
      };
    },
  );
}

/**
 * 完整内容字段白名单：
 *   - 包含 Activity 全部业务字段（含 steps/materials 等）
 *   - 排除内部审计信息：auditReason / isReviewed / reviewStatus
 *   - 收费字段不在此查询里（由 readActivityPricing 单独读取后合并，避免触碰白名单）
 */
const ACTIVITY_FULL_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  ageRange: true,
  category: true,
  duration: true,
  coverImage: true,
  accentColor: true,
  materials: true,
  prerequisite: true,
  steps: true,
  parentPrompt: true,
  observationTips: true,
  alternativePlay: true,
  developmentalDomain: true,
  safetyReminder: true,
  stopCondition: true,
  source: true,
  isVip: true,
  createdAt: true,
  updatedAt: true,
} as const;
