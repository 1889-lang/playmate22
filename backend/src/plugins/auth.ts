import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';

/** 管理员令牌载荷（typ 固定为 admin） */
export interface AdminJwtPayload {
  sub: string;
  username: string;
  role: 'super_admin' | 'admin';
  typ: 'admin';
}

/** 小程序用户令牌载荷（typ 固定为 user，sub 为 users.id） */
export interface UserJwtPayload {
  sub: string;
  typ: 'user';
}

export type AnyJwtPayload = AdminJwtPayload | UserJwtPayload;

function hasBearerToken(request: FastifyRequest): boolean {
  const header = request.headers.authorization;
  return typeof header === 'string' && header.trim().length > 0;
}

/**
 * 管理员认证：与小程序用户接口完全分离（不同的路由前缀 + 独立的 JWT 载荷类型）。
 * 行为保持与 T2 之前完全一致：无令牌 401，typ!=admin 403。
 */
export function registerAdminAuth(app: FastifyInstance): void {
  app.decorate(
    'authenticateAdmin',
    async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      try {
        await request.jwtVerify();
      } catch {
        throw new UnauthorizedError();
      }

      const user = request.user as Partial<AdminJwtPayload> | undefined;
      if (!user || user.typ !== 'admin') {
        throw new ForbiddenError('该令牌不具备管理员权限');
      }
    },
  );
}

/**
 * 小程序用户认证：
 *   - authenticateUser：必须携带有效用户令牌；管理员令牌访问用户接口返回 403
 *   - optionalUser：游客可访问；但携带了无效/非用户令牌时不能静默降级为游客
 */
export function registerUserAuth(app: FastifyInstance): void {
  app.decorate(
    'authenticateUser',
    async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      try {
        await request.jwtVerify();
      } catch {
        throw new UnauthorizedError();
      }

      const payload = request.user as Partial<UserJwtPayload> | undefined;
      if (!payload || payload.typ !== 'user') {
        // 管理员令牌走到这里：身份类型不匹配，不能当作普通用户
        throw new ForbiddenError('该令牌不是用户登录令牌');
      }
      if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
        throw new UnauthorizedError();
      }
    },
  );

  app.decorate(
    'optionalUser',
    async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
      if (!hasBearerToken(request)) {
        // 游客访问：不设置 request.user，交由路由自行判断
        return;
      }
      try {
        await request.jwtVerify();
      } catch {
        // 带了令牌但无效：明确报错，不能当作游客放行
        throw new UnauthorizedError('登录状态已失效，请重新登录');
      }

      const payload = request.user as Partial<UserJwtPayload> | undefined;
      if (!payload || payload.typ !== 'user') {
        throw new ForbiddenError('该令牌不是用户登录令牌');
      }
    },
  );
}
