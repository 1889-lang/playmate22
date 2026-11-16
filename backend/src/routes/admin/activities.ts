import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import { NotFoundError, ValidationError } from '../../lib/errors.js';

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
  page?: number;
  pageSize?: number;
}

interface ActivityParams {
  id: string;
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

      return { items, total, page, pageSize };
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
      // 全字段返回：materials/steps/observationTips 等 JSON 原样透出，不做任何改写
      return activity;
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
}
