import type { FastifyRequest } from 'fastify';
import type { FastifyReply } from 'fastify';
import type { AdminJwtPayload, UserJwtPayload } from '../plugins/auth.js';

declare module 'fastify' {
  interface FastifyInstance {
    /** 管理员令牌校验：无令牌 401，typ!=admin 403 */
    authenticateAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** 用户令牌校验：无令牌 401，typ!=user 403 */
    authenticateUser: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** 游客可选：无令牌放行；令牌无效或非用户令牌则拒绝 */
    optionalUser: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    /** 管理员与普通用户共用签名器，靠 typ 严格区分身份类型 */
    payload: AdminJwtPayload | UserJwtPayload;
    user: AdminJwtPayload | UserJwtPayload;
  }
}
