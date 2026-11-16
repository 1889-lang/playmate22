import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { ForbiddenError, UnauthorizedError, AppError } from '../../lib/errors.js';
import { currentExchangeImpl, currentWechatConfig } from '../../lib/wechat.js';
import type { UserJwtPayload } from '../../plugins/auth.js';

interface LoginBody {
  code: string;
}

/** 用户令牌固定 7 天（T2 产品决策：暂不引入 Refresh Token） */
const USER_TOKEN_EXPIRES_IN = '7d';

const CONFIG_ERROR_MESSAGE: Record<'WECHAT_NOT_CONFIGURED' | 'WECHAT_CONFIG_INCOMPLETE', string> = {
  WECHAT_NOT_CONFIGURED: '微信登录未配置，暂不可用',
  WECHAT_CONFIG_INCOMPLETE: '微信登录配置不完整（AppID 与 AppSecret 必须成对配置）',
};

/**
 * 小程序用户登录：
 * - 身份唯一来源是微信 code2session 返回的 openid，绝不接受前端传入 openId/userId
 * - 用 openid 做唯一键 upsert，重复登录幂等，不重复建号
 * - unionId 仅在微信返回时写入，缺失时保留库里已有值
 * - 只签发 typ:'user' 的令牌，与管理员令牌严格隔离
 * - 不创建 Purchase / UserEntitlement，不产生任何虚假订单或权益
 */
export async function publicAuthRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: LoginBody }>(
    '/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 1, maxLength: 512 },
          },
        },
      },
    },
    async (request) => {
      const code = request.body.code.trim();
      if (!code) throw new AppError(400, 'VALIDATION_ERROR', '登录凭证不能为空');

      // 1) 配置校验：缺失时给出明确错误，绝不伪造登录成功
      const resolution = currentWechatConfig();
      if (!resolution.ok) {
        throw new AppError(503, resolution.code, CONFIG_ERROR_MESSAGE[resolution.code]);
      }

      // 2) 服务端换取 openid（session_key 不会离开该函数）
      const session = await currentExchangeImpl()(code, resolution.config);

      // 3) 幂等建号 / 命中已有用户
      const prisma = getPrisma();
      const user = await prisma.user.upsert({
        where: { openId: session.openId },
        create: session.unionId
          ? { openId: session.openId, unionId: session.unionId }
          : { openId: session.openId },
        // unionId 缺失时写空对象，绝不覆盖库中已有值
        update: session.unionId ? { unionId: session.unionId } : {},
        select: { id: true, status: true },
      });

      if (user.status !== 'active') throw new ForbiddenError('该账号已被禁用');

      // 4) 签发用户令牌（覆盖全局 2h 默认值，固定 7 天）
      const token = await app.jwt.sign(
        { sub: user.id, typ: 'user' },
        { expiresIn: USER_TOKEN_EXPIRES_IN },
      );

      // 只返回最小信息：不含 openId / unionId / session_key
      return { token, user: { id: user.id, status: user.status } };
    },
  );

  app.get(
    '/auth/me',
    { preHandler: [app.authenticateUser] },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const prisma = getPrisma();
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, status: true },
      });
      if (!user) throw new UnauthorizedError('用户不存在或已注销');
      if (user.status !== 'active') throw new ForbiddenError('该账号已被禁用');
      return { user: { id: user.id, status: user.status } };
    },
  );
}
