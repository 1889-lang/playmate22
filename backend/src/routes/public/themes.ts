import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { NotFoundError } from '../../lib/errors.js';
import {
  EMPTY_ENTITLEMENTS,
  getUserIdFromRequest,
  isThemeUnlocked,
  loadEffectiveEntitlements,
  type EffectiveEntitlements,
} from '../../lib/entitlement.js';

/** 主题公开展示字段白名单（不含任何权益/订单内部数据） */
const THEME_PUBLIC_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  description: true,
  targetGoal: true,
  ageRange: true,
  coverImage: true,
  isPaid: true,
  price: true,
  sortOrder: true,
} as const;

/** 活动预览字段白名单：物理上不包含 materials/steps/parentPrompt 等完整内容字段 */
const ACTIVITY_PREVIEW_SELECT = {
  id: true,
  title: true,
  subtitle: true,
  ageRange: true,
  category: true,
  duration: true,
  coverImage: true,
  accentColor: true,
} as const;

/** 游客或无权益时的空结果（避免每次请求新建对象） */
function emptyEntitlements(): EffectiveEntitlements {
  return EMPTY_ENTITLEMENTS;
}

/**
 * 主题公开接口（游客可访问）：
 *   GET /themes      主题列表（status=published，sortOrder asc，含 unlocked 标记）
 *   GET /themes/:id  主题详情 + 活动预览（只含 approved 活动，按 ThemeActivity.sortOrder asc）
 *
 * 安全约定：
 *   - 活动预览用 select 白名单物理隔离，未解锁时查询与响应都不含完整内容字段
 *   - 不存在或 offline 的主题统一 404，不区分报错文案
 *   - 身份只取 JWT sub，不接受任何前端传入的 userId/权限参数
 *   - 响应不包含 Purchase / UserEntitlement 等内部数据，游客响应不含会员信息
 */
export async function publicThemeRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/themes',
    { preHandler: [app.optionalUser] },
    async (request) => {
      const prisma = getPrisma();
      // status 仅用于内部解锁判断，响应前剥离（响应白名单见 THEME_PUBLIC_SELECT）
      const themes = await prisma.theme.findMany({
        where: { status: 'published' },
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: { ...THEME_PUBLIC_SELECT, status: true },
      });

      const userId = getUserIdFromRequest(request.user);
      const entitlements = userId
        ? await loadEffectiveEntitlements(prisma, userId)
        : emptyEntitlements();

      const items = themes.map((row) => {
        const { status, ...theme } = row;
        return { ...theme, unlocked: isThemeUnlocked({ ...theme, status }, entitlements) };
      });

      return { items };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/themes/:id',
    {
      preHandler: [app.optionalUser],
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request) => {
      const prisma = getPrisma();
      const themeId = request.params.id;

      // status 仅用于内部校验与解锁判断，响应前剥离
      const row = await prisma.theme.findUnique({
        where: { id: themeId },
        select: { ...THEME_PUBLIC_SELECT, status: true },
      });
      // 不存在与 offline 统一 404，不泄露主题存在性差异
      if (!row || row.status !== 'published') throw new NotFoundError('主题不存在');
      const { status, ...theme } = row;

      const userId = getUserIdFromRequest(request.user);
      const entitlements = userId
        ? await loadEffectiveEntitlements(prisma, userId)
        : emptyEntitlements();
      const unlocked = isThemeUnlocked({ ...theme, status }, entitlements);

      // 只取 approved 的活动；关联活动缺失（异常数据）也会被 is 过滤掉
      const links = await prisma.themeActivity.findMany({
        where: { themeId, activity: { is: { reviewStatus: 'approved' } } },
        orderBy: [{ sortOrder: 'asc' }, { activityId: 'asc' }],
        select: { sortOrder: true, roleTag: true, activity: { select: ACTIVITY_PREVIEW_SELECT } },
      });

      const activities = links
        .filter((link) => link.activity !== null)
        .map((link) => ({
          ...link.activity,
          roleTag: link.roleTag,
          sortOrder: link.sortOrder,
          // locked 按主题是否解锁计算
          locked: !unlocked,
        }));

      return { theme: { ...theme, unlocked }, activities };
    },
  );
}
