import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { getPrisma } from '../../lib/prisma.js';
import { ForbiddenError, UnauthorizedError } from '../../lib/errors.js';

interface LoginBody {
  username: string;
  password: string;
}

/**
 * 管理员登录：
 * - 账号来自 admins 表，密码仅存 bcrypt 哈希
 * - 不允许任何前端/后端硬编码账号密码
 * - 首次创建管理员请执行 `npm run db:seed`（账号由环境变量提供）
 */
export async function adminAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: LoginBody }>(
    '/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['username', 'password'],
          properties: {
            username: { type: 'string', minLength: 1, maxLength: 64 },
            password: { type: 'string', minLength: 8, maxLength: 128 },
          },
        },
      },
    },
    async (request) => {
      const { username, password } = request.body;
      const prisma = getPrisma();

      const admin = await prisma.admin.findUnique({ where: { username } });
      // 统一的模糊提示，避免暴露账号是否存在
      if (!admin) throw new UnauthorizedError('账号或密码不正确');
      if (admin.status !== 'active') throw new ForbiddenError('该管理员账号已被禁用');

      const matched = await bcrypt.compare(password, admin.passwordHash);
      if (!matched) throw new UnauthorizedError('账号或密码不正确');

      const token = await request.server.jwt.sign({
        sub: admin.id,
        username: admin.username,
        role: admin.role,
        typ: 'admin',
      });

      prisma.admin
        .update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } })
        .catch((error: unknown) => request.log.warn({ err: error }, 'update lastLoginAt failed'));

      return {
        token,
        admin: {
          id: admin.id,
          username: admin.username,
          displayName: admin.displayName,
          role: admin.role,
        },
      };
    },
  );

  app.get(
    '/auth/me',
    { preHandler: [app.authenticateAdmin] },
    async (request) => {
      const prisma = getPrisma();
      const adminId = request.user.sub;
      const admin = await prisma.admin.findUnique({
        where: { id: adminId },
        select: { id: true, username: true, displayName: true, role: true, status: true, lastLoginAt: true },
      });
      if (!admin) throw new UnauthorizedError('管理员不存在或已被移除');
      return { admin };
    },
  );
}
