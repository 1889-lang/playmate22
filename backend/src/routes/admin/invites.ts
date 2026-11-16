import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import type { InviteTxClient } from '../../lib/invite.js';
import { getInviteOps, type RawSqlClient } from '../../lib/invite-data.js';

interface InvitesQuery {
  status?: string;
  /** 按邀请人 / 被邀请人精确查询 */
  inviterId?: string;
  inviteeId?: string;
  /** 绑定时间区间（YYYY-MM-DD，含首尾自然日） */
  dateFrom?: string;
  dateTo?: string;
  /** 只看异常：过期未完成 / 邀请人因额度未发 / 已完成但邀请人未发 */
  anomaly?: boolean;
  page?: number;
  pageSize?: number;
}

interface RewardsQuery {
  userId?: string;
  role?: 'inviter' | 'invitee';
  relatedRecordId?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}

/** YYYY-MM-DD → 当日 00:00:00（北京时区按 UTC+8 折算，与业务口径一致） */
function dayStart(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 60 * 60 * 1000);
}

/** YYYY-MM-DD → 次日 00:00:00（用于 < 上界，含当日全天） */
function dayEndExclusive(value: string): Date | null {
  const start = dayStart(value);
  if (!start) return null;
  return new Date(start.getTime() + 24 * 60 * 60 * 1000);
}

/**
 * 后台邀请管理（只读）：
 *   GET /api/admin/invites          邀请关系列表（可按邀请人/被邀请人/时间/异常筛选）
 *   GET /api/admin/invites/rewards  邀请奖励发放流水（按用户/角色/时间/邀请记录筛选）
 *
 * 边界：后台不提供任何运营写操作。邀请关系由小程序绑定接口创建，
 * 奖励只由服务端打卡链路触发；此处的筛选与流水仅用于核对与追溯。
 */
export async function adminInviteRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: InvitesQuery }>(
    '/invites',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        status: { type: 'string', enum: ['pending', 'completed', 'expired'] },
        inviterId: { type: 'string', minLength: 1, maxLength: 64 },
        inviteeId: { type: 'string', minLength: 1, maxLength: 64 },
        dateFrom: { type: 'string', maxLength: 32 },
        dateTo: { type: 'string', maxLength: 32 },
        anomaly: { type: 'boolean' },
      }),
    },
    async (request) => {
      const prisma = getPrisma() as unknown as InviteTxClient;
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { status, inviterId, inviteeId, dateFrom, dateTo, anomaly } = request.query;

      const where: Record<string, unknown> = {};
      if (status) where.status = status;
      if (inviterId?.trim()) where.inviterId = inviterId.trim();
      if (inviteeId?.trim()) where.inviteeId = inviteeId.trim();

      const from = dateFrom ? dayStart(dateFrom) : null;
      const to = dateTo ? dayEndExclusive(dateTo) : null;
      if (from || to) {
        const boundAt: Record<string, Date> = {};
        if (from) boundAt.gte = from;
        if (to) boundAt.lt = to;
        where.boundAt = boundAt;
      }

      // 异常口径：过期未完成、邀请人因额度被跳过、已完成但邀请人未发放
      if (anomaly) {
        where.OR = [
          { status: 'expired' },
          { inviterSkipReason: { not: null } },
          { status: 'completed', inviterRewarded: false },
        ];
      }

      const [items, total] = await Promise.all([
        prisma.inviteRecord.findMany({
          where,
          orderBy: [{ boundAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            inviterId: true,
            inviteeId: true,
            inviteCode: true,
            boundAt: true,
            deadlineAt: true,
            validDaysCount: true,
            status: true,
            rewardedAt: true,
            inviterRewarded: true,
            inviterSkipReason: true,
            createdAt: true,
          },
        }),
        prisma.inviteRecord.count({ where }),
      ]);

      // 发奖补偿任务状态（P6）：一条邀请记录一条任务，含尝试次数与最近错误
      const tasks = await getInviteOps(prisma as unknown as RawSqlClient).rewardTask.listByInviteRecords(
        items.map((row) => String(row.id)),
      );
      const taskMap = new Map(tasks.map((t) => [t.inviteRecordId, t]));

      // 附带双方账号信息（仅 id / 创建时间 / 状态），便于运营核对
      const rows = await Promise.all(
        items.map(async (row) => {
          const [inviter, invitee, inviteeGrant] = await Promise.all([
            prisma.user.findUnique({
              where: { id: row.inviterId as string },
              select: { id: true, createdAt: true, status: true },
            }),
            prisma.user.findUnique({
              where: { id: row.inviteeId as string },
              select: { id: true, createdAt: true, status: true },
            }),
            // 被邀请人是否已拿到自己的 7 天（与邀请人额度无关）
            prisma.vipGrantLog.count({
              where: {
                userId: row.inviteeId as string,
                source: 'invite',
                relatedRecordId: row.id as string,
              },
            }),
          ]);
          const task = taskMap.get(String(row.id)) ?? null;
          return {
            ...row,
            rewardState: task ? task.state : row.inviterRewarded ? 'success' : 'none',
            rewardAttempts: task ? task.attempts : 0,
            rewardLastError: task ? task.lastError : null,
            rewardNextRetryAt: task ? task.nextRetryAt : null,
            /** 被邀请人奖励是否已发放 */
            inviteeRewarded: inviteeGrant > 0,
            inviter: inviter
              ? { id: inviter.id, createdAt: inviter.createdAt, status: inviter.status }
              : null,
            invitee: invitee
              ? { id: invitee.id, createdAt: invitee.createdAt, status: invitee.status }
              : null,
          };
        }),
      );

      return { items: rows, total, page, pageSize };
    },
  );

  /**
   * 奖励发放流水：每次发放一条，含来源、角色、天数、发放前后到期时间。
   * 用于核对「双方各得 7 天」是否都到位，以及排查重复发放（同一记录同一用户只会有 1 条）。
   */
  app.get<{ Querystring: RewardsQuery }>(
    '/invites/rewards',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        userId: { type: 'string', minLength: 1, maxLength: 64 },
        role: { type: 'string', enum: ['inviter', 'invitee'] },
        relatedRecordId: { type: 'string', minLength: 1, maxLength: 64 },
        dateFrom: { type: 'string', maxLength: 32 },
        dateTo: { type: 'string', maxLength: 32 },
      }),
    },
    async (request) => {
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { userId, role, relatedRecordId, dateFrom, dateTo } = request.query;

      const where: Record<string, unknown> = { source: 'invite' };
      if (userId?.trim()) where.userId = userId.trim();
      if (role) where.role = role;
      if (relatedRecordId?.trim()) where.relatedRecordId = relatedRecordId.trim();

      const from = dateFrom ? dayStart(dateFrom) : null;
      const to = dateTo ? dayEndExclusive(dateTo) : null;
      if (from || to) {
        const createdAt: Record<string, Date> = {};
        if (from) createdAt.gte = from;
        if (to) createdAt.lt = to;
        where.createdAt = createdAt;
      }

      const [items, total] = await Promise.all([
        prisma.vipGrantLog.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: {
            id: true,
            userId: true,
            source: true,
            relatedRecordId: true,
            role: true,
            days: true,
            beforeExpireAt: true,
            afterExpireAt: true,
            createdAt: true,
          },
        }),
        prisma.vipGrantLog.count({ where }),
      ]);

      return { items, total, page, pageSize };
    },
  );
}
