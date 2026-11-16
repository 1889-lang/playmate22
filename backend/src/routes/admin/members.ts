import type { FastifyInstance, FastifyRequest } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import { AppError, ForbiddenError, NotFoundError } from '../../lib/errors.js';
import type { InviteTxClient } from '../../lib/invite.js';
import { getMemberOps, type MemberStatusFilter } from '../../lib/member-data.js';
import { env } from '../../config/env.js';

interface MembersQuery {
  keyword?: string;
  memberStatus?: MemberStatusFilter;
  page?: number;
  pageSize?: number;
}

interface CompensateBody {
  days: number;
  reason: string;
}

function requireSuperAdmin(request: FastifyRequest): void {
  const user = request.user as { role?: string } | undefined;
  if (!user || user.role !== 'super_admin') {
    throw new ForbiddenError('人工补偿仅限超级管理员操作');
  }
}

/**
 * 会员管理接口：
 *   GET  /api/admin/members             会员列表（用户 + 会员状态 + 来源 + 发放汇总）
 *   GET  /api/admin/members/:userId     会员详情（权益列表 + 发放流水）
 *   POST /api/admin/members/:userId/compensate  人工补偿入口（super_admin + 审计；不实际发放）
 *
 * 人工补偿安全设计（对齐任务约束「不得实际发放生产权益」）：
 *   - 权限：仅 super_admin；普通 admin 返回 403
 *   - 审计：每次尝试（无论成败）都写结构化审计日志（pino，含管理员/目标用户/天数/原因）
 *   - 效果：当前阶段不执行任何权益写入。开关 ADMIN_COMPENSATION_ENABLED 未开启时返回 409；
 *     即使开启，也只返回 501（实际发放需要 vip_grant_logs.source 增加 'admin' 枚举值 +
 *     数据库迁移，须走单独评审，本接口为将来接入预留权限与审计框架）
 */
export async function adminMemberRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: MembersQuery }>(
    '/members',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        keyword: { type: 'string', maxLength: 64 },
        memberStatus: { type: 'string', enum: ['active', 'expired', 'none'] },
      }),
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { keyword, memberStatus } = request.query;

      const { rows, total } = await getMemberOps(db).listMembers({
        keyword: keyword?.trim() || undefined,
        memberStatus,
        skip,
        take,
        now: new Date(),
      });

      return { items: rows, total, page, pageSize };
    },
  );

  app.get<{ Params: { userId: string } }>(
    '/members/:userId',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        params: {
          type: 'object',
          required: ['userId'],
          additionalProperties: false,
          properties: { userId: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const detail = await getMemberOps(db).getMemberDetail(request.params.userId);
      if (!detail) {
        throw new NotFoundError('用户不存在');
      }
      return detail;
    },
  );

  app.post<{ Params: { userId: string }; Body: CompensateBody }>(
    '/members/:userId/compensate',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        params: {
          type: 'object',
          required: ['userId'],
          additionalProperties: false,
          properties: { userId: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['days', 'reason'],
          properties: {
            days: { type: 'integer', minimum: 1, maximum: 3650 },
            reason: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request) => {
      requireSuperAdmin(request);
      const admin = request.user as { sub: string; username: string };
      const { days, reason } = request.body;

      // 审计日志：无论后续是否执行，权限通过的尝试全部留痕
      request.log.warn({
        audit: 'member_compensation',
        adminId: admin.sub,
        adminUsername: admin.username,
        targetUserId: request.params.userId,
        days,
        reason,
        compensationEnabled: env.ADMIN_COMPENSATION_ENABLED,
        executed: false,
      }, '人工补偿尝试（审计）');

      if (!env.ADMIN_COMPENSATION_ENABLED) {
        throw new AppError(
          409,
          'COMPENSATION_DISABLED',
          '人工补偿发放当前已关闭（ADMIN_COMPENSATION_ENABLED 未开启），本次操作已记录审计日志，未发放任何权益',
        );
      }

      // 开关开启也不发放：实际发放需要 vip_grant_logs/entitlement source 支持 'admin' + 迁移，
      // 属于会改动共享数据模型的变更，须单独评审后再接入（见冲突记录）
      throw new AppError(
        501,
        'COMPENSATION_NOT_IMPLEMENTED',
        '人工补偿的实际发放尚未接入（需要先扩展权益来源枚举并完成数据库迁移评审），本次操作已记录审计日志，未发放任何权益',
      );
    },
  );
}
