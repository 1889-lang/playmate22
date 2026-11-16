import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';

interface BabiesQuery {
  keyword?: string;
  page?: number;
  pageSize?: number;
}

/**
 * GET /api/admin/babies —— 宝宝档案列表（只读）
 * 搜索：nickname 包含 OR userId 精确。
 * 一用户一档案由 babies.user_id 唯一约束保证；birthday 为空即返回 null，后端不做月龄推算。
 */
export async function adminBabyRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: BabiesQuery }>(
    '/babies',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        keyword: { type: 'string', maxLength: 64 },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const keyword = request.query.keyword?.trim();

      const where: Prisma.BabyWhereInput = keyword
        ? { OR: [{ nickname: { contains: keyword } }, { userId: keyword }] }
        : {};

      const [rows, total] = await Promise.all([
        prisma.baby.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            userId: true,
            nickname: true,
            birthday: true,
            createdAt: true,
            // 仅取 openId 用于后台识别用户，不返回用户其他字段
            user: { select: { openId: true } },
          },
        }),
        prisma.baby.count({ where }),
      ]);

      const items = rows.map(({ user, ...baby }) => ({
        ...baby,
        userOpenId: user?.openId ?? null,
      }));

      return { items, total, page, pageSize };
    },
  );
}
