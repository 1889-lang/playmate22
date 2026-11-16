import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import type { UserJwtPayload } from '../../plugins/auth.js';
import {
  ensureInviteCode,
  expireOverdueInvites,
  inviteDeadlineFrom,
  INVITE_MONTHLY_LIMIT,
  INVITE_REQUIRED_DAYS,
  INVITE_REWARD_DAYS,
  INVITE_TASK_DAYS,
  retryPendingInviteRewards,
  shanghaiMonthRange,
  type InviteTxClient,
} from '../../lib/invite.js';
import { getInviteOps, type InviteRewardTaskRow, type RawSqlClient } from '../../lib/invite-data.js';

const INVITE_CODE_PATTERN = /^[A-Z0-9]{4,16}$/;

/**
 * 小程序邀请接口（均需用户令牌；身份只取 JWT sub）：
 *   GET  /api/public/invite/info      我的邀请码与汇总
 *   POST /api/public/invite/bind      新用户绑定邀请关系
 *   GET  /api/public/invite/progress  我邀请的好友与任务进度
 *
 * 边界：
 *   - inviterId / inviteeId 只来自服务端身份与库内数据，绝不信任前端传值
 *   - 新人资格：未绑定过邀请 + 无任何打卡记录（不设注册时长门槛）
 *   - 任务窗口：新人注册时间起 7×24 小时（users.created_at + 7d），与绑定时间无关
 *   - 达标口径：窗口内「连续 3 个自然日」有效使用（P4），有效使用只认服务端参与凭证
 *   - 双方各得 7 天：邀请人受每月 3 次额度约束，被邀请人不受额度影响
 *   - 绑定/进度全部为服务端数据，前端只读
 */
export async function publicInviteRoutes(app: FastifyInstance): Promise<void> {
  const db = () => getPrisma() as unknown as InviteTxClient;

  app.get('/invite/info', { preHandler: [app.authenticateUser] }, async (request) => {
    const payload = request.user as UserJwtPayload;
    const prisma = db();
    await expireOverdueInvites(prisma);
    // 惰性补偿：用户打开邀请页时顺带重试历史失败的发奖任务（幂等，失败不影响读取）
    await safeRetryRewards(prisma);

    const inviteCode = await ensureInviteCode(prisma, payload.sub);

    const [totalInvited, inProgressCount, completedCount] = await Promise.all([
      prisma.inviteRecord.count({ where: { inviterId: payload.sub } }),
      prisma.inviteRecord.count({ where: { inviterId: payload.sub, status: 'pending' } }),
      prisma.inviteRecord.count({ where: { inviterId: payload.sub, status: 'completed' } }),
    ]);

    const month = shanghaiMonthRange(new Date());
    const monthlyRewardUsed = await prisma.vipGrantLog.count({
      where: {
        userId: payload.sub,
        source: 'invite',
        role: 'inviter',
        createdAt: { gte: month.start, lt: month.end },
      },
    });

    return {
      inviteCode,
      totalInvited,
      inProgressCount,
      completedCount,
      monthlyRewardUsed,
      monthlyRewardLimit: INVITE_MONTHLY_LIMIT,
      monthlyRewardRemaining: Math.max(0, INVITE_MONTHLY_LIMIT - monthlyRewardUsed),
      taskDays: INVITE_TASK_DAYS,
      requiredDays: INVITE_REQUIRED_DAYS,
      /** 连续 N 个自然日有效使用才算达标（P4） */
      consecutive: true,
    };
  });

  app.post<{ Body: { inviteCode?: string } }>(
    '/invite/bind',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['inviteCode'],
          properties: {
            inviteCode: { type: 'string', minLength: 4, maxLength: 16 },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const inviteeId = payload.sub;
      const code = String(request.body.inviteCode ?? '').trim().toUpperCase();
      if (!INVITE_CODE_PATTERN.test(code)) {
        throw new ValidationError('邀请码格式不正确');
      }

      const prisma = db();

      // 1) 不能重复绑定：inviteeId 全局唯一
      const existing = await prisma.inviteRecord.findFirst({
        where: { inviteeId },
        select: { id: true },
      });
      if (existing) {
        throw new AppError(409, 'ALREADY_BOUND', '已绑定过邀请人，不能重复绑定');
      }

      // 2) 邀请码必须真实存在
      const inviter = await prisma.user.findUnique({
        where: { inviteCode: code },
        select: { id: true, status: true },
      });
      if (!inviter || (inviter.status as string) !== 'active') {
        throw new AppError(404, 'INVITE_CODE_INVALID', '邀请码不存在或已失效');
      }
      if (inviter.id === inviteeId) {
        throw new AppError(400, 'SELF_INVITE', '不能邀请自己');
      }

      // 3) 新人资格判定：无任何打卡记录（不设注册时长门槛）
      const invitee = await prisma.user.findUnique({
        where: { id: inviteeId },
        select: { createdAt: true },
      });
      if (!invitee) throw new AppError(401, 'UNAUTHORIZED', '用户不存在或已注销');
      const recordCount = await prisma.activityRecord.count({ where: { userId: inviteeId } });
      if (recordCount > 0) {
        throw new AppError(403, 'NOT_NEW_USER', '已有陪玩记录，仅新用户可参与邀请活动');
      }

      // 4) 窗口判定：7×24 小时从新人注册时间起算，不是从绑定时间起算
      const createdAt = invitee.createdAt as Date;
      const deadlineAt = inviteDeadlineFrom(createdAt);
      const now = new Date();
      if (now.getTime() >= deadlineAt.getTime()) {
        throw new AppError(403, 'INVITE_WINDOW_CLOSED', '注册已满 7 天，无法再参与邀请活动');
      }

      // 5) 绑定（inviteeId 唯一约束兜底并发）
      try {
        const record = await prisma.inviteRecord.create({
          data: {
            inviterId: inviter.id as string,
            inviteeId,
            inviteCode: code,
            boundAt: now,
            deadlineAt,
            validDaysCount: 0,
            status: 'pending',
          },
        });
        return {
          invite: {
            id: record.id as string,
            status: record.status as string,
            boundAt: record.boundAt as Date,
            deadlineAt: record.deadlineAt as Date,
            validDaysCount: 0,
          },
        };
      } catch (error) {
        const err = error as { code?: string };
        if (err.code === 'P2002') {
          throw new AppError(409, 'ALREADY_BOUND', '已绑定过邀请人，不能重复绑定');
        }
        throw error;
      }
    },
  );

  app.get('/invite/progress', { preHandler: [app.authenticateUser] }, async (request) => {
    const payload = request.user as UserJwtPayload;
    const prisma = db();
    await expireOverdueInvites(prisma);
    await safeRetryRewards(prisma);

    const items = await prisma.inviteRecord.findMany({
      where: { inviterId: payload.sub },
      orderBy: [{ boundAt: 'desc' }],
      select: {
        id: true,
        inviteeId: true,
        boundAt: true,
        deadlineAt: true,
        validDaysCount: true,
        status: true,
        rewardedAt: true,
        inviterRewarded: true,
        inviterSkipReason: true,
      },
    });

    const month = shanghaiMonthRange(new Date());
    const monthlyRewardUsed = await prisma.vipGrantLog.count({
      where: {
        userId: payload.sub,
        source: 'invite',
        role: 'inviter',
        createdAt: { gte: month.start, lt: month.end },
      },
    });

    // 发奖任务状态（P6）：任务完成→待发放→成功/不发放/失败，后台与小程序都可追踪
    const tasks = await getInviteOps(prisma as unknown as RawSqlClient).rewardTask.listByInviter(payload.sub);
    const taskMap = new Map<string, InviteRewardTaskRow>(tasks.map((t) => [t.inviteRecordId, t]));

    // 被邀请人是否已拿到自己的 7 天（每条约 1 次 count，邀请条数有限，代价可忽略）
    const inviteeRewardedFlags = await Promise.all(
      items.map(async (row) => {
        const n = await prisma.vipGrantLog.count({
          where: {
            userId: row.inviteeId as string,
            source: 'invite',
            relatedRecordId: row.id as string,
          },
        });
        return n > 0;
      }),
    );

    return {
      items: items.map((row, index) => {
        const task = taskMap.get(String(row.id)) ?? null;
        const rewarded = row.inviterRewarded === true;
        const skipReason = (row.inviterSkipReason as string | null) ?? null;
        return {
          // 被邀请人 ID 脱敏展示，不暴露完整用户 ID
          inviteeMasked: maskUserId(row.inviteeId as string),
          boundAt: row.boundAt as Date,
          deadlineAt: row.deadlineAt as Date,
          validDaysCount: row.validDaysCount as number,
          status: row.status as string,
          rewardedAt: row.rewardedAt as Date | null,
          inviterRewarded: rewarded,
          inviterSkipReason: skipReason,
          /** 被邀请人（好友）是否已获得 7 天会员：与邀请人额度无关 */
          inviteeRewarded: inviteeRewardedFlags[index] === true,
          /** none=未到发奖阶段；pending=待发放；success；skipped；failed=待重试 */
          rewardState: task ? task.state : rewarded ? 'success' : skipReason ? 'skipped' : 'none',
          rewardAttempts: task ? task.attempts : 0,
          rewardLastError: task ? task.lastError : null,
          rewardNextRetryAt: task ? task.nextRetryAt : null,
        };
      }),
      total: items.length,
      monthlyRewardUsed,
      monthlyRewardLimit: INVITE_MONTHLY_LIMIT,
      monthlyRewardRemaining: Math.max(0, INVITE_MONTHLY_LIMIT - monthlyRewardUsed),
      requiredDays: INVITE_REQUIRED_DAYS,
      rewardDays: INVITE_REWARD_DAYS,
      /** 连续 N 个自然日有效使用才算达标（P4） */
      consecutive: true,
    };
  });
}

/** 发奖补偿：失败只记日志，绝不影响邀请页读取 */
async function safeRetryRewards(prisma: InviteTxClient): Promise<void> {
  try {
    await retryPendingInviteRewards(prisma, { limit: 10 });
  } catch {
    // 补偿失败下次读取或定时任务会再试
  }
}

/** 用户 ID 脱敏：保留首尾各 4 位 */
function maskUserId(id: string): string {
  if (id.length <= 8) return id.slice(0, 2) + '****';
  return id.slice(0, 4) + '****' + id.slice(-4);
}
