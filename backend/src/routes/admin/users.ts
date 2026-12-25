import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';

interface UsersQuery {
  keyword?: string;
  status?: 'active' | 'disabled';
  page?: number;
  pageSize?: number;
}

/**
 * GET /api/admin/users —— 用户列表（只读）
 * 搜索：userId 精确 OR openId 包含；status 精确筛选。
 * 仅返回后台展示所需字段，杜绝 openId 之外的敏感信息与任何凭据。
 */
export async function adminUserRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: UsersQuery }>(
    '/users',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        keyword: { type: 'string', maxLength: 64 },
        status: { type: 'string', enum: ['active', 'disabled'] },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const keyword = request.query.keyword?.trim();

      const where: Prisma.UserWhereInput = {
        ...(keyword ? { OR: [{ id: keyword }, { openId: { contains: keyword } }] } : {}),
        ...(request.query.status ? { status: request.query.status } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.user.findMany({
          where,
          // createdAt 可能同秒重复，追加 id 保证分页顺序稳定
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          // 不返回 unionId：后台列表未使用，属于不必要的跨应用身份标识（PII 最小化）
          select: { id: true, openId: true, status: true, createdAt: true },
        }),
        prisma.user.count({ where }),
      ]);

      return { items, total, page, pageSize };
    },
  );
}
