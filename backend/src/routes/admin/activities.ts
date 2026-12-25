import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import { AppError, NotFoundError, ValidationError } from '../../lib/errors.js';
import type { AdminJwtPayload } from '../../plugins/auth.js';
import {
  ACTIVITY_PRICING_TYPES,
  appendAdminAudit,
  normalizePricingType,
  pricingLabel,
  readActivityPricing,
  readPricingMap,
  writeActivityPricing,
  type ActivityPricingType,
} from '../../lib/activity-pricing.js';

/** 允许后台编辑的字段白名单（严格五字段，与 Prisma VarChar 长度一致） */
const EDITABLE_ACTIVITY_FIELDS = ['title', 'subtitle', 'ageRange', 'category', 'duration'] as const;

const activityPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(255).nullable(),
    ageRange: z.string().trim().min(1).max(32),
    category: z.string().trim().min(1).max(32),
    duration: z.string().trim().min(1).max(32),
  })
  .partial();

interface ActivitiesQuery {
  keyword?: string;
  reviewStatus?: 'approved' | 'pending_safety_audit';
  ageRange?: string;
  category?: string;
  /** 收费类型筛选：unconfigured = 历史数据待配置（pricing_type IS NULL） */
  pricingType?: 'free' | 'vip' | 'theme' | 'unconfigured';
  page?: number;
  pageSize?: number;
}

interface ActivityParams {
  id: string;
}

/** 收费配置请求体：themeId 仅在 pricingType=theme 时生效；confirm 用于线上活动二次确认 */
interface PricingBody {
  pricingType?: string;
  themeId?: string | null;
  confirm?: boolean;
}

/**
 * 管理后台活动接口：
 *   GET   /activities      列表（筛选 + 分页，只读）
 *   GET   /activities/:id  详情（全部原始内容字段原样返回）
 *   PATCH /activities/:id  编辑标题/subtitle/月龄/分类/时长（严格五字段白名单）
 * 审核状态、安全字段与内容 JSON 均为只读，任何写接口都不能修改。
 */
export async function adminActivityRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: ActivitiesQuery }>(
    '/activities',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        keyword: { type: 'string', maxLength: 120 },
        reviewStatus: { type: 'string', enum: ['approved', 'pending_safety_audit'] },
        ageRange: { type: 'string', maxLength: 32 },
        category: { type: 'string', maxLength: 32 },
        pricingType: { type: 'string', enum: ['free', 'vip', 'theme', 'unconfigured'] },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const keyword = request.query.keyword?.trim();

      const where: Prisma.ActivityWhereInput = {
        ...(keyword ? { title: { contains: keyword } } : {}),
        ...(request.query.reviewStatus ? { reviewStatus: request.query.reviewStatus } : {}),
        ...(request.query.ageRange ? { ageRange: request.query.ageRange } : {}),
        ...(request.query.category ? { category: request.query.category } : {}),
      };
      // 收费类型在生成物之外（本次新增列），按需透传，不影响既有筛选字段
      if (request.query.pricingType) {
        (where as Record<string, unknown>).pricingType =
          request.query.pricingType === 'unconfigured' ? null : request.query.pricingType;
      }

      const [items, total] = await Promise.all([
        prisma.activity.findMany({
          where,
          // 活动 ID 沿用 act-xx 编码，按 id 升序即为内容库原始顺序且完全确定
          orderBy: [{ id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            title: true,
            subtitle: true,
            ageRange: true,
            category: true,
            duration: true,
            coverImage: true,
            isReviewed: true,
            reviewStatus: true,
            auditReason: true,
            accentColor: true,
            isVip: true,
            updatedAt: true,
          },
        }),
        prisma.activity.count({ where }),
      ]);

      const pricingMap = await readPricingMap(
        prisma,
        items.map((item) => item.id),
      );
      const themeIds = Array.from(
        new Set(
          items
            .map((item) => pricingMap.get(item.id)?.pricingThemeId)
            .filter((id): id is string => typeof id === 'string' && id !== ''),
        ),
      );
      const themeTitles = new Map<string, string>();
      if (themeIds.length > 0) {
        const themes = await prisma.theme.findMany({
          where: { id: { in: themeIds } },
          select: { id: true, title: true },
        });
        for (const theme of themes) themeTitles.set(theme.id, theme.title);
      }

      const withPricing = items.map((item) => {
        const pricing = pricingMap.get(item.id);
        const type = pricing?.pricingType ?? null;
        return {
          ...item,
          pricingType: type,
          pricingThemeId: pricing?.pricingThemeId ?? null,
          pricingThemeTitle: pricing?.pricingThemeId
            ? (themeTitles.get(pricing.pricingThemeId) ?? null)
            : null,
          pricingConfigured: type !== null,
          pricingLabel: pricingLabel(type),
          pricingUpdatedAt: pricing?.pricingUpdatedAt ?? null,
        };
      });

      return { items: withPricing, total, page, pageSize };
    },
  );

  app.get<{ Params: ActivityParams }>(
    '/activities/:id',
    {
      preHandler: [app.authenticateAdmin],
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
      const activity = await prisma.activity.findUnique({ where: { id: request.params.id } });
      if (!activity) throw new NotFoundError('活动不存在');
      const pricing = await readActivityPricing(prisma, activity.id);
      const theme = pricing?.pricingThemeId
        ? await prisma.theme.findUnique({
          where: { id: pricing.pricingThemeId },
          select: { id: true, title: true, status: true, isPaid: true },
        })
        : null;
      // 全字段返回：materials/steps/observationTips 等 JSON 原样透出，不做任何改写
      return {
        ...activity,
        pricingType: pricing?.pricingType ?? null,
        pricingThemeId: pricing?.pricingThemeId ?? null,
        pricingThemeTitle: theme?.title ?? null,
        pricingConfigured: normalizePricingType(pricing?.pricingType) !== null,
        pricingLabel: pricingLabel(pricing?.pricingType ?? null),
        pricingUpdatedAt: pricing?.pricingUpdatedAt ?? null,
      };
    },
  );

  /**
   * PATCH /activities/:id —— 仅允许修改内容标题类字段。
   * 审核状态、安全字段、JSON 内容字段一律不进入 update data；
   * 请求体不使用 Fastify JSON Schema（默认 removeAdditional 会静默剥离非法字段），
   * 改为显式白名单校验 + zod，确保非法字段被明确拒绝。
   */
  app.patch<{ Params: ActivityParams }>(
    '/activities/:id',
    { preHandler: [app.authenticateAdmin] },
    async (request) => {
      const body: unknown = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ValidationError('请求体必须是 JSON 对象');
      }

      const keys = Object.keys(body as Record<string, unknown>);
      if (keys.length === 0) throw new ValidationError('请求体不能为空，至少需要提交一个可编辑字段');

      const unknownKeys = keys.filter(
        (key) => !(EDITABLE_ACTIVITY_FIELDS as readonly string[]).includes(key),
      );
      if (unknownKeys.length > 0) {
        throw new ValidationError(`不允许修改以下字段：${unknownKeys.join('、')}`, {
          allowedFields: [...EDITABLE_ACTIVITY_FIELDS],
        });
      }

      const parsed = activityPatchSchema.parse(body);

      const prisma = getPrisma();
      const existing = await prisma.activity.findUnique({
        where: { id: request.params.id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError('活动不存在');

      // data 只由白名单字段构成，审核状态与内容 JSON 不可能被写入
      return prisma.activity.update({
        where: { id: request.params.id },
        data: {
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.subtitle !== undefined ? { subtitle: parsed.subtitle } : {}),
          ...(parsed.ageRange !== undefined ? { ageRange: parsed.ageRange } : {}),
          ...(parsed.category !== undefined ? { category: parsed.category } : {}),
          ...(parsed.duration !== undefined ? { duration: parsed.duration } : {}),
        },
      });
    },
  );

  /** GET /pricing-themes —— 收费配置可选主题（只列已发布，避免把下架主题配给活动） */
  app.get('/pricing-themes', { preHandler: [app.authenticateAdmin] }, async () => {
    const prisma = getPrisma();
    const items = await prisma.theme.findMany({
      where: { status: 'published' },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: { id: true, title: true, isPaid: true, price: true },
    });
    return { items };
  });

  /**
   * PUT /activities/:id/pricing —— 开放与收费设置（与安全审核状态相互独立）
   *
   *   - free  免费开放：所有用户可参与
   *   - vip   会员专享：需要有效会员
   *   - theme 付费主题：必须指定一个已发布主题，需单独购买（会员不自动解锁）
   *
   * 约束：
   *   - theme 缺主题 / 主题不存在 / 主题已下架 → 400，不落库
   *   - free、vip 一律清空 pricingThemeId，避免残留错误关联
   *   - 已上线（approved）活动修改收费方式必须显式 confirm，防止误改线上收入配置
   *   - 变更与审计日志在同一事务提交：操作人 / 时间 / 前后值
   */
  app.put<{ Params: ActivityParams; Body: PricingBody }>(
    '/activities/:id/pricing',
    { preHandler: [app.authenticateAdmin] },
    async (request) => {
      const body: unknown = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ValidationError('请求体必须是 JSON 对象');
      }
      const allowed = ['pricingType', 'themeId', 'confirm'];
      const unknownKeys = Object.keys(body as Record<string, unknown>).filter(
        (key) => !allowed.includes(key),
      );
      if (unknownKeys.length > 0) {
        throw new ValidationError(`不允许提交以下字段：${unknownKeys.join('、')}`, {
          allowedFields: allowed,
        });
      }

      const input = body as PricingBody;
      const pricingType = String(input.pricingType ?? '');
      if (!(ACTIVITY_PRICING_TYPES as readonly string[]).includes(pricingType)) {
        throw new ValidationError('pricingType 只能是 free / vip / theme');
      }

      const prisma = getPrisma();
      const activity = await prisma.activity.findUnique({
        where: { id: request.params.id },
        select: { id: true, reviewStatus: true, title: true },
      });
      if (!activity) throw new NotFoundError('活动不存在');

      let themeId: string | null = null;
      let themeTitle: string | null = null;
      if (pricingType === 'theme') {
        const candidate = String(input.themeId ?? '').trim();
        if (!candidate) {
          throw new ValidationError('选择「付费主题」时必须指定主题 ID');
        }
        const theme = await prisma.theme.findUnique({
          where: { id: candidate },
          select: { id: true, title: true, status: true },
        });
        if (!theme) throw new ValidationError('主题不存在，无法绑定');
        if (theme.status !== 'published') throw new ValidationError('主题已下架，无法绑定');
        themeId = theme.id;
        themeTitle = theme.title;
      }

      const before = await readActivityPricing(prisma, activity.id);
      const nextType = pricingType as ActivityPricingType;
      const changed =
        (before?.pricingType ?? null) !== nextType ||
        (before?.pricingThemeId ?? null) !== themeId;

      // 已上线活动改收费方式：必须二次确认（前端弹确认框后带 confirm: true）
      if (changed && activity.reviewStatus === 'approved' && input.confirm !== true) {
        throw new AppError(
          409,
          'PRICING_CONFIRM_REQUIRED',
          '该活动已上线，修改收费方式需要二次确认',
          { pricingType: nextType, themeId },
        );
      }

      const admin = request.user as AdminJwtPayload;
      const afterSnapshot = {
        pricingType: nextType,
        pricingThemeId: themeId,
      };
      const beforeSnapshot = {
        pricingType: before?.pricingType ?? null,
        pricingThemeId: before?.pricingThemeId ?? null,
      };

      const saved = await prisma.$transaction(async (tx) => {
        const txClient = tx as unknown as typeof prisma;
        const snapshot = await writeActivityPricing(txClient, activity.id, nextType, themeId);
        await appendAdminAudit(txClient, {
          adminId: String(admin.sub ?? ''),
          action: 'activity.pricing.update',
          targetType: 'activity',
          targetId: activity.id,
          before: beforeSnapshot,
          after: afterSnapshot,
        });
        return snapshot;
      });

      return {
        id: activity.id,
        pricingType: saved.pricingType,
        pricingThemeId: saved.pricingThemeId,
        pricingThemeTitle: themeTitle,
        pricingConfigured: saved.pricingType !== null,
        pricingLabel: pricingLabel(saved.pricingType),
        pricingUpdatedAt: saved.pricingUpdatedAt,
        changed,
      };
    },
  );
}
