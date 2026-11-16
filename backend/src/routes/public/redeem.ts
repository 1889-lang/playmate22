import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import type { UserJwtPayload } from '../../plugins/auth.js';
import type { InviteTxClient } from '../../lib/invite.js';
import { redeemCode } from '../../lib/redeem.js';

const CODE_MAX = 40;

/**
 * 小程序兑换码接口：
 *   POST /api/public/redeem  兑换一个会员时长码（需登录）
 *
 * 安全边界：
 *   - 用户身份只取 JWT sub，绝不接受请求体里的用户 ID
 *   - 兑换码状态由服务端原子抢占判定，客户端无法并发烧码
 *   - 成功即在同一事务内发放会员（source=redeem），失败整体回滚
 */
export async function publicRedeemRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: { code: string } }>(
    '/redeem',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: {
            code: { type: 'string', minLength: 4, maxLength: CODE_MAX },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const db = getPrisma() as unknown as InviteTxClient;
      const result = await redeemCode(db, payload.sub, request.body.code);
      return {
        ok: true,
        days: result.days,
        beforeExpireAt: result.beforeExpireAt,
        afterExpireAt: result.afterExpireAt,
      };
    },
  );
}
