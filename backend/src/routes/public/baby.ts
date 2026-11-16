import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { ValidationError } from '../../lib/errors.js';
import type { UserJwtPayload } from '../../plugins/auth.js';

interface BabyBody {
  nickname?: string | null;
  birthday?: string | null;
}

/** 公开返回字段：不含 userId 之外的身份信息，openId 永不出现在用户端响应 */
const BABY_SELECT = {
  id: true,
  nickname: true,
  birthday: true,
  createdAt: true,
  updatedAt: true,
} as const;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 生日解析：
 *   - null / 空串 → null（用户主动清空，允许）
 *   - 仅接受 YYYY-MM-DD，且必须是真实存在的日期
 *   - 不允许未来日期（未出生的宝宝没有生日）
 * 说明：绝不从月龄反推生日（schema 明确禁止），月龄仍只存小程序本地。
 */
function parseBirthday(value: string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '') return null;
  if (!DATE_ONLY.test(text)) throw new ValidationError('birthday 必须为 YYYY-MM-DD 格式');
  const date = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) throw new ValidationError('birthday 不是有效日期');
  // 用回写字符串校验，拦截 2026-02-30 这类非法日期
  if (date.toISOString().slice(0, 10) !== text) throw new ValidationError('birthday 不是有效日期');
  const today = new Date();
  const todayText = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate(),
  ).padStart(2, '0')}`;
  if (text > todayText) throw new ValidationError('birthday 不能晚于今天');
  return date;
}

/**
 * 小程序宝宝档案接口（需用户令牌）：
 *   GET /api/public/baby   读取当前用户档案，无档案返回 { baby: null }
 *   PUT /api/public/baby   新建或更新（一用户一档案，按 userId upsert）
 *
 * 边界：
 *   - userId 只取自 JWT sub，绝不接受客户端传入
 *   - 只允许 nickname / birthday 两个字段，其余字段一律 400
 *   - 月龄（currentMonths）不在数据模型中，禁止由生日反推写库，也不接收该字段
 */
export async function publicBabyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/baby', { preHandler: [app.authenticateUser] }, async (request) => {
    const payload = request.user as UserJwtPayload;
    const prisma = getPrisma();
    const baby = await prisma.baby.findUnique({
      where: { userId: payload.sub },
      select: BABY_SELECT,
    });
    return { baby: baby ?? null };
  });

  app.put<{ Body: BabyBody }>(
    '/baby',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            nickname: { type: ['string', 'null'], maxLength: 32 },
            birthday: { type: ['string', 'null'], maxLength: 10 },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const body: BabyBody = request.body ?? {};
      const hasNickname = Object.prototype.hasOwnProperty.call(body, 'nickname');
      const hasBirthday = Object.prototype.hasOwnProperty.call(body, 'birthday');
      if (!hasNickname && !hasBirthday) {
        throw new ValidationError('至少提交 nickname 或 birthday 之一');
      }

      // 仅把本次提交的字段写入，未提交的字段保持库中原值
      const data: { nickname?: string | null; birthday?: Date | null } = {};
      if (hasNickname) {
        const raw = body.nickname;
        const text = typeof raw === 'string' ? raw.trim() : '';
        data.nickname = text === '' ? null : text;
      }
      if (hasBirthday) {
        data.birthday = parseBirthday(body.birthday);
      }

      const prisma = getPrisma();
      const baby = await prisma.baby.upsert({
        where: { userId: payload.sub },
        create: { userId: payload.sub, ...data },
        update: data,
        select: BABY_SELECT,
      });
      return { baby };
    },
  );
}
