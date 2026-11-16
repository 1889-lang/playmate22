import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { ValidationError } from '../../lib/errors.js';
import type { UserJwtPayload } from '../../plugins/auth.js';

type FeedbackType = 'bug' | 'content' | 'suggestion' | 'other';

interface FeedbackBody {
  type?: FeedbackType;
  content: string;
}

/** 提交后只回执最小信息：状态、类型、时间，不回显其他用户数据 */
const FEEDBACK_SELECT = {
  id: true,
  type: true,
  status: true,
  createdAt: true,
} as const;

const MAX_CONTENT_LENGTH = 1000;

/**
 * 小程序用户反馈接口：
 *   POST /api/public/feedback  提交反馈（登录用户自动关联 userId，游客允许提交但 userId 为空）
 *
 * 边界：
 *   - 后台读取沿用现有 GET /api/admin/feedback（只读 + 状态流转），本接口不新增后台能力
 *   - status 一律由服务端写入 pending，客户端提交 status/handledBy 会被 schema 拒绝
 *   - 不打印反馈正文，避免日志留存用户隐私
 */
export async function publicFeedbackRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: FeedbackBody }>(
    '/feedback',
    {
      preHandler: [app.optionalUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['content'],
          properties: {
            type: { type: 'string', enum: ['bug', 'content', 'suggestion', 'other'] },
            content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_LENGTH },
          },
        },
      },
    },
    async (request) => {
      const body: FeedbackBody = request.body;
      const content = String(body.content ?? '').trim();
      if (content === '') throw new ValidationError('反馈内容不能为空');

      // 只有合法用户令牌才会带 typ:'user'（optionalUser 已校验），游客为 undefined
      const payload = request.user as UserJwtPayload | undefined;
      const userId = payload && payload.typ === 'user' ? payload.sub : null;

      const prisma = getPrisma();
      const feedback = await prisma.feedback.create({
        data: {
          userId,
          type: body.type ?? 'other',
          content,
          // status 使用 schema 默认值 pending，客户端无法指定
        },
        select: FEEDBACK_SELECT,
      });

      return { feedback };
    },
  );
}
