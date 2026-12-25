import type { FastifyInstance } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getPrisma } from '../../lib/prisma.js';
import { ForbiddenError, UnauthorizedError, AppError } from '../../lib/errors.js';
import { currentExchangeImpl, currentWechatConfig } from '../../lib/wechat.js';
import { env, type AppEnv } from '../../config/env.js';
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

/** dev 测试登录的 openId 固定前缀（与微信 openid 空间隔离，不会冲突） */
const DEV_LOGIN_OPENID_PREFIX = 'devtest_';
/** dev 测试登录用户标识白名单（小写字母/数字/下划线/连字符，1–32 位） */
const DEV_LOGIN_TAG_PATTERN = '^[a-z0-9_-]{1,32}$';

/**
 * dev 测试登录路由是否注册。三个条件缺一不可，在应用启动注册时一次性判定：
 *   1) NODE_ENV !== 'production'
 *   2) DEV_LOGIN_ENABLED === true
 *   3) DEV_LOGIN_TOKEN 非空
 * 生产环境该路由的代码路径根本不存在（不是隐藏入口，也不是运行时拒绝）。
 */
export function shouldRegisterDevLogin(
  e: Pick<AppEnv, 'NODE_ENV' | 'DEV_LOGIN_ENABLED' | 'DEV_LOGIN_TOKEN'>,
): boolean {
  return e.NODE_ENV !== 'production' && e.DEV_LOGIN_ENABLED === true && e.DEV_LOGIN_TOKEN.length > 0;
}

/** 恒定时间比较请求头密钥与配置密钥：先做 SHA-256 归一长度，再 timingSafeEqual */
function devLoginTokenMatches(
  providedHeader: string | string[] | undefined,
  expected: string,
): boolean {
  // 重复头只取第一个值（与 Fastify/Nginx 的常见合并语义一致，避免逗号拼接伪造）
  const provided = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
  const providedHash = createHash('sha256').update(String(provided ?? '')).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}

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

  // dev 环境专用测试登录：生产环境永远不注册（见 shouldRegisterDevLogin）
  if (shouldRegisterDevLogin(env)) {
    app.post<{ Body: { openIdTag: string } }>(
      '/auth/dev-login',
      {
        schema: {
          headers: {
            type: 'object',
            required: ['x-dev-login-token'],
            properties: {
              'x-dev-login-token': { type: 'string', minLength: 1, maxLength: 256 },
            },
          },
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['openIdTag'],
            properties: {
              openIdTag: {
                type: 'string',
                minLength: 1,
                maxLength: 32,
                pattern: DEV_LOGIN_TAG_PATTERN,
              },
            },
          },
        },
      },
      async (request) => {
        // 独立密钥校验：失败时既不建号也不签发令牌
        if (!devLoginTokenMatches(request.headers['x-dev-login-token'], env.DEV_LOGIN_TOKEN)) {
          throw new AppError(401, 'DEV_LOGIN_UNAUTHORIZED', 'dev 登录密钥无效');
        }

        // 测试用户身份：openId = 固定前缀 + 受限字符的标签，绝不接受任意用户 ID / 管理员身份
        const openId = DEV_LOGIN_OPENID_PREFIX + request.body.openIdTag;

        // 与微信登录同一套幂等建号逻辑（按 openId upsert）
        const prisma = getPrisma();
        const user = await prisma.user.upsert({
          where: { openId },
          create: { openId },
          update: {},
          select: { id: true, status: true },
        });

        if (user.status !== 'active') throw new ForbiddenError('该账号已被禁用');

        // 与正式登录完全相同的用户令牌（typ:'user'，7 天），业务鉴权不绕过
        const token = await app.jwt.sign(
          { sub: user.id, typ: 'user' },
          { expiresIn: USER_TOKEN_EXPIRES_IN },
        );

        return { token, user: { id: user.id, status: user.status } };
      },
    );
  }
}
