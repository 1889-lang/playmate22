import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';

interface RecordsQuery {
  userId?: string;
  activityId?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}

/**
 * GET /api/admin/records —— 成长记录列表（只读）
 * 历史数据兼容原则：activityTitle 原样返回；activityId 允许为空且不做标题反查补全；
 * durationMinutes / totalCount 的历史默认值不解释为真实统计。
 * legacyId 仅在审计需要时返回，此处作为审计字段附带，不用于页面展示。
 */
export async function adminRecordRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RecordsQuery }>(
    '/records',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        userId: { type: 'string', maxLength: 191 },
        activityId: { type: 'string', maxLength: 16 },
        dateFrom: { type: 'string', format: 'date-time' },
        dateTo: { type: 'string', format: 'date-time' },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { userId, activityId, dateFrom, dateTo } = request.query;

      const playedAt: Prisma.DateTimeFilter = {
        ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
        ...(dateTo ? { lte: new Date(dateTo) } : {}),
      };

      const where: Prisma.ActivityRecordWhereInput = {
        ...(userId ? { userId } : {}),
        ...(activityId ? { activityId } : {}),
        ...(dateFrom || dateTo ? { playedAt } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.activityRecord.findMany({
          where,
          orderBy: [{ playedAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            userId: true,
            activityId: true,
            activityTitle: true,
            durationMinutes: true,
            totalCount: true,
            mood: true,
            coverImage: true,
            playedAt: true,
          },
        }),
        prisma.activityRecord.count({ where }),
      ]);

      return { items, total, page, pageSize };
    },
  );
}
