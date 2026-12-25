import type { FastifyInstance } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import type { UserJwtPayload } from '../../plugins/auth.js';
import {
  ensureInviteCode,
  expireOverdueInvites,
  inviteDeadlineFrom,
  rewardOnBind,
  INVITE_REWARD_DAYS,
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
 * 边界（2026-11-20 最终规则，覆盖此前所有打卡方案）：
 *   - inviterId / inviteeId 只来自服务端身份与库内数据，绝不信任前端传值
 *   - 成功注册且邀请关系有效绑定后立即发奖：双方各得 3 天会员，无任何打卡门槛
 *   - 仅点击邀请链接不绑定、不发奖；必须登录后通过本接口绑定成功才触发
 *   - 幂等：inviteeId 全局唯一 + 每条邀请关系只发一次；不限制邀请人每月获奖次数
 *   - 双方会员有效期均顺延 3 天，不覆盖已有剩余时间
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
      // 仅作展示统计：本月已获得的邀请奖励次数（不再有上限，也不参与任何发放判断）
      monthlyRewardUsed,
      rewardDays: INVITE_REWARD_DAYS,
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

      // 3) 确认被邀请人已成功注册且账号有效。
      //    本接口有 authenticateUser 前置（有效 typ=user 令牌），这里再查库确认用户真实存在、
      //    status=active，作为「成功注册」的服务端凭据。不再要求打卡记录、活动或宝宝档案。
      const invitee = await prisma.user.findUnique({
        where: { id: inviteeId },
        select: { createdAt: true, status: true },
      });
      if (!invitee) throw new AppError(401, 'UNAUTHORIZED', '用户不存在或已注销');
      if ((invitee.status as string) !== 'active') {
        throw new AppError(403, 'USER_DISABLED', '账号已被禁用，无法参与邀请活动');
      }

      // 4) 绑定（inviteeId 唯一约束兜底并发）。
      //    deadlineAt 仅为兼容历史字段/后台展示而写入，新规则不再有 7 天窗口门槛。
      const now = new Date();
      const deadlineAt = inviteDeadlineFrom(invitee.createdAt as Date);
      let recordId: string;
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
        recordId = record.id as string;
      } catch (error) {
        const err = error as { code?: string };
        if (err.code === 'P2002') {
          throw new AppError(409, 'ALREADY_BOUND', '已绑定过邀请人，不能重复绑定');
        }
        throw error;
      }

      // 5) 注册成功且关系有效绑定 → 立即发奖（双方各 3 天）。
      //    幂等/顺延/失败补偿沿用 completeInviteAndReward；发奖失败不回滚已建立的绑定关系，
      //    交由待发奖任务补偿重试。返回发奖结果供前端提示。
      const reward = await rewardOnBind(prisma, recordId);
      const finalRecord = await prisma.inviteRecord.findFirst({
        where: { id: recordId },
        select: { status: true, rewardedAt: true, inviterRewarded: true },
      });
      return {
        invite: {
          id: recordId,
          status: (finalRecord?.status as string) ?? 'completed',
          boundAt: now,
          deadlineAt,
          validDaysCount: 0,
        },
        reward: {
          rewarded: reward.rewarded,
          inviteeRewarded: reward.inviteeRewarded === true,
          deferred: reward.deferred,
          days: INVITE_REWARD_DAYS,
        },
      };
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

    // 被邀请人是否已拿到自己的 3 天（每条约 1 次 count，邀请条数有限，代价可忽略）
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
          /** 被邀请人（好友）是否已获得 3 天会员：与邀请人额度无关 */
          inviteeRewarded: inviteeRewardedFlags[index] === true,
          /** none=未到发奖阶段；pending=待发放；success；skipped；failed=待重试 */
          rewardState: task ? task.state : rewarded ? 'success' : skipReason ? 'skipped' : 'none',
          rewardAttempts: task ? task.attempts : 0,
          rewardLastError: task ? task.lastError : null,
          rewardNextRetryAt: task ? task.nextRetryAt : null,
        };
      }),
      total: items.length,
      // 仅作展示统计：本月已获得的邀请奖励次数（不再有上限，也不参与任何发放判断）
      monthlyRewardUsed,
      rewardDays: INVITE_REWARD_DAYS,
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
