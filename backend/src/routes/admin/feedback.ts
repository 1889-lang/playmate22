import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import { NotFoundError, UnauthorizedError, ValidationError } from '../../lib/errors.js';

/** 与 Prisma FeedbackStatus 枚举保持一一对应 */
const feedbackPatchSchema = z
  .object({
    status: z.enum(['pending', 'processing', 'resolved', 'closed']),
  })
  .strict();

const FEEDBACK_SELECT = {
  id: true,
  userId: true,
  type: true,
  content: true,
  status: true,
  handledByAdminId: true,
  handledAt: true,
  createdAt: true,
} as const;

interface FeedbackQuery {
  status?: 'pending' | 'processing' | 'resolved' | 'closed';
  type?: 'bug' | 'content' | 'suggestion' | 'other';
  userId?: string;
  page?: number;
  pageSize?: number;
}

/**
 * 管理后台反馈接口：
 *   GET   /feedback      列表（只读，筛选 + 分页）
 *   PATCH /feedback/:id  处理状态变更（仅 status，处理人取自当前管理员）
 * userId / handledByAdminId / handledAt 均允许为空；不存在处理历史表，
 * handledByAdminId/handledAt 仅记录最后一次处理。
 */
export async function adminFeedbackRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: FeedbackQuery }>(
    '/feedback',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        status: { type: 'string', enum: ['pending', 'processing', 'resolved', 'closed'] },
        type: { type: 'string', enum: ['bug', 'content', 'suggestion', 'other'] },
        userId: { type: 'string', maxLength: 191 },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);

      const where: Prisma.FeedbackWhereInput = {
        ...(request.query.status ? { status: request.query.status } : {}),
        ...(request.query.type ? { type: request.query.type } : {}),
        ...(request.query.userId ? { userId: request.query.userId } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.feedback.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            userId: true,
            type: true,
            content: true,
            status: true,
            handledByAdminId: true,
            handledAt: true,
            createdAt: true,
          },
        }),
        prisma.feedback.count({ where }),
      ]);

      return { items, total, page, pageSize };
    },
  );

  /**
   * PATCH /feedback/:id —— 仅修改处理状态。
   * 处理人取自当前登录管理员（JWT sub），客户端无法传入；
   * 状态未变化时不写库，handledAt 保持原值，不制造虚假处理记录。
   */
  app.patch<{ Params: { id: string } }>(
    '/feedback/:id',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 32 } },
        },
      },
    },
    async (request) => {
      const body: unknown = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ValidationError('请求体必须是 JSON 对象');
      }
      const keys = Object.keys(body as Record<string, unknown>);
      if (keys.length === 0) throw new ValidationError('请求体不能为空，必须提交 status');
      const unknownKeys = keys.filter((key) => key !== 'status');
      if (unknownKeys.length > 0) {
        throw new ValidationError(`不允许提交以下字段：${unknownKeys.join('、')}`, {
          allowedFields: ['status'],
        });
      }

      const { status } = feedbackPatchSchema.parse(body);

      const adminId = request.user?.sub;
      if (!adminId) throw new UnauthorizedError('无法识别当前管理员身份');

      const prisma = getPrisma();
      const existing = await prisma.feedback.findUnique({
        where: { id: request.params.id },
        select: { id: true, status: true },
      });
      if (!existing) throw new NotFoundError('反馈不存在');

      if (existing.status === status) {
        // 状态未变化：不更新 handledAt，也不改写处理人
        return prisma.feedback.findUnique({
          where: { id: request.params.id },
          select: FEEDBACK_SELECT,
        });
      }

      return prisma.feedback.update({
        where: { id: request.params.id },
        data: { status, handledByAdminId: adminId, handledAt: new Date() },
        select: FEEDBACK_SELECT,
      });
    },
  );
}
