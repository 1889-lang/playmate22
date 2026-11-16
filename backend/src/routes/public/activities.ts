import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, NotFoundError } from '../../lib/errors.js';
import {
  EMPTY_ENTITLEMENTS,
  getUserIdFromRequest,
  isThemeUnlocked,
  loadEffectiveEntitlements,
  type EffectiveEntitlements,
  type ThemeVisibilityLike,
} from '../../lib/entitlement.js';

interface ListQuery {
  page?: number;
  pageSize?: number;
  ageRange?: string;
  category?: string;
}

/**
 * GET /api/public/activities
 * 小程序侧只读接口：仅返回审核通过（approved）的活动。
 * 数据库未配置时由错误处理器返回 503 DATABASE_UNAVAILABLE。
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

      const [items, total] = await Promise.all([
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

      // 1) 权限判断（只读主题关联的权限字段，绝不触碰完整内容）
      //    付费判断统一基于 Theme.isPaid（不看 Activity.isVip）
      const links = await prisma.themeActivity.findMany({
        where: { activityId },
        select: { theme: { select: { id: true, isPaid: true, status: true } } },
      });
      // 关联主题可能为空（异常数据），flatMap 直接剔除空值并把类型收窄为实际行类型
      const linkedThemes: ThemeVisibilityLike[] = links.flatMap((link) =>
        link.theme ? [link.theme] : [],
      );

      if (linkedThemes.length === 0) {
        // 2a) 无关联主题 → 按现有免费活动兼容策略，游客可看完整内容
      } else {
        const publishedThemes = linkedThemes.filter((theme) => theme.status === 'published');
        // 2b) 只关联 offline 主题（无任何已发布主题）→ 不通过公开接口访问
        if (publishedThemes.length === 0) throw new NotFoundError('活动不存在');

        // 2c) 关联了已发布免费主题 → 游客可看完整内容（多主题时免费主题即可放行）
        if (!publishedThemes.some((theme) => !theme.isPaid)) {
          // 2d) 全部为已发布付费主题：须登录且拥有至少一个关联付费主题的有效权益
          const userId = getUserIdFromRequest(request.user);
          const entitlements: EffectiveEntitlements = userId
            ? await loadEffectiveEntitlements(prisma, userId)
            : EMPTY_ENTITLEMENTS;

          const unlocked = publishedThemes.some((theme) => isThemeUnlocked(theme, entitlements));
          if (!unlocked) {
            throw new AppError(403, 'ENTITLEMENT_REQUIRED', '该活动属于付费主题，解锁后可查看完整内容');
          }
        }
      }

      // 3) 权限全部通过后才查询完整内容（未解锁用户永远不会触发这次查询）
      //    完整字段白名单：业务字段全量，审计字段一律不返回
      const activity = await prisma.activity.findUnique({
        where: { id: activityId },
        select: ACTIVITY_FULL_SELECT,
      });
      if (!activity) throw new NotFoundError('活动不存在');
      return { activity };
    },
  );
}

/**
 * 完整内容字段白名单：
 *   - 包含 Activity 全部业务字段（含 steps/materials 等）
 *   - 排除内部审计信息：auditReason / isReviewed / reviewStatus
 *   - 详情路由在权益校验通过前不执行本查询之外的内容返回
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
