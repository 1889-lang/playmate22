/**
 * 邀请好友奖励（业务核心）
 *
 * 业务规则（产品定稿，勿擅自更改）：
 *   - 新人注册后 7 天内「连续 3 个自然日」有效使用活动 → 邀请人得 7 天会员
 *   - 「7 天」= 新人注册时间（users.created_at）起 7×24 小时窗口；
 *     与绑定时间无关：临近窗口末尾绑定则剩余时间相应缩短，窗口已过不允许绑定
 *   - 连续口径（2026-11-13 修正，见 P4）：以最近一个有效使用日为终点向前数连续天数；
 *     中间断一天即归零，从新的有效使用日重新累计。同一自然日多次只计 1 天（Asia/Shanghai）
 *   - 有效使用只认服务端签发的参与凭证（activity_sessions.verified），
 *     不再统计 activity_records —— 打卡记录可以被纯 API 构造，不能作为有效使用证据
 *   - 双方各得 7 天（2026-11-16 补齐）：邀请人 + 被邀请人各发放 7 天会员。
 *     此前实现只发邀请人（P5），但小程序与后台文案一直承诺「双方各得」，
 *     属于 UI 承诺与后端行为不一致的缺陷，本次按产品规则修正为双方发放。
 *     被邀请人的发放不受邀请人月度额度影响（额度只约束邀请人刷量）
 *   - 新人资格：从未绑定过邀请关系（inviteeId 全局唯一）+ 无任何打卡记录 + 非自我邀请；
 *     不设"注册时长"门槛（2026-11-12 修正：原 72 小时限制未经产品确认，已移除）
 *   - 邀请人每个自然月（北京时间）最多 3 次邀请奖励；达到上限后不发放，
 *     并在邀请记录上记 inviterSkipReason='monthly_limit'。额度只统计 role='inviter' 流水
 *   - 会员发放：无有效会员从当前时间起算；已有会员从原到期时间顺延 7 天，
 *     绝不覆盖或缩短原期限（每次发放新增一条 membership 权益行，
 *     startsAt = max(now, 现有最晚到期)，既有权益行一律不修改）
 *   - 发放可靠性（P6）：任务完成与发奖拆成两步——先提交「任务完成 + 待发奖任务」，
 *     再在独立事务里发奖；发奖失败只标记任务 failed 并按退避重试，绝不静默丢失
 *   - 权益来源记录在 vip_grant_logs，(relatedRecordId, userId) 唯一防重复发奖
 */

import { randomBytes } from 'node:crypto';
import { getInviteOps } from './invite-data.js';

/** 常量（产品规则） */
export const INVITE_TASK_DAYS = 7;
export const INVITE_REQUIRED_DAYS = 3;
export const INVITE_REWARD_DAYS = 7;
export const INVITE_MONTHLY_LIMIT = 3;
/** 邀请任务窗口长度：从新人注册时间起算 7×24 小时 */
export const INVITE_WINDOW_MS = INVITE_TASK_DAYS * 24 * 60 * 60 * 1000;

/** 邀请流水的发放角色：区分邀请人奖励与被邀请人奖励（月度额度只算 inviter） */
export type InviteGrantRole = 'inviter' | 'invitee';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 邀请码字符集：去除易混淆的 0/O/1/I/L */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * 本模块使用的最小 Prisma 数据面（不依赖生成类型，便于独立测试；
 * 真实 PrismaClient 结构上与该接口兼容，调用处统一 as unknown as 转换）。
 */
export interface InviteTxClient {
  inviteRecord: {
    findFirst(args: {
      where: Record<string, unknown>;
      select?: Record<string, boolean>;
      orderBy?: Array<Record<string, string>>;
    }): Promise<Record<string, unknown> | null>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    update(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<Record<string, unknown>>;
    findMany(args: {
      where: Record<string, unknown>;
      select?: Record<string, boolean>;
      orderBy?: Array<Record<string, string>>;
      skip?: number;
      take?: number;
    }): Promise<Array<Record<string, unknown>>>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
    create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
  };
  vipGrantLog: {
    count(args: { where: Record<string, unknown> }): Promise<number>;
    create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
  };
  userEntitlement: {
    findFirst(args: {
      where: Record<string, unknown>;
      orderBy?: Array<Record<string, string>>;
      select?: Record<string, boolean>;
    }): Promise<Record<string, unknown> | null>;
    create(args: { data: Record<string, unknown> }): Promise<Record<string, unknown>>;
  };
  activityRecord: {
    findMany(args: { where: Record<string, unknown>; select?: Record<string, boolean> }): Promise<
      Array<Record<string, unknown>>
    >;
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
  user: {
    findUnique(args: { where: Record<string, unknown>; select?: Record<string, boolean> }): Promise<
      Record<string, unknown> | null
    >;
    update(args: { where: Record<string, unknown>; data: Record<string, unknown>; select?: Record<string, boolean> }): Promise<Record<string, unknown>>;
  };
  /** 原生查询：用于事务内 SELECT ... FOR UPDATE 取得行锁 */
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
  /** 原生写入：用于活动凭证/发奖任务两张表的 SQL 访问（生成物未含其委托） */
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $transaction<T>(fn: (tx: InviteTxClient) => Promise<T>): Promise<T>;
}

/* ---------------- 时间工具（Asia/Shanghai） ---------------- */

/**
 * 邀请任务截止时间：新人注册时间 + 7×24 小时。
 * 注意：这是唯一口径，不得用绑定时间代替注册时间（否则老账号临期绑定可无限延长）。
 */
export function inviteDeadlineFrom(registeredAt: Date): Date {
  return new Date(registeredAt.getTime() + INVITE_WINDOW_MS);
}

/** 任一时刻对应的北京自然日键：YYYY-MM-DD */
export function shanghaiDateKey(date: Date): string {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

/** 北京自然月边界：[start, end)，用于月度奖励上限统计 */
export function shanghaiMonthRange(now: Date): { start: Date; end: Date } {
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  // 用 UTC 组装北京时间月首月末，再减回偏移
  const startUtc = Date.UTC(year, month, 1) - SHANGHAI_OFFSET_MS;
  const endUtc = Date.UTC(year, month + 1, 1) - SHANGHAI_OFFSET_MS;
  return { start: new Date(startUtc), end: new Date(endUtc) };
}

/**
 * 连续有效使用天数（P4 口径）：以「最近一个有效使用日」为终点向前数。
 *
 *   ['2026-11-01','2026-11-02','2026-11-03'] → 3（达标）
 *   ['2026-11-01','2026-11-02','2026-11-04'] → 1（断了，从 04 重新算）
 *   ['2026-11-01','2026-11-03','2026-11-04','2026-11-05'] → 3（05 当刻达标）
 *
 * 传进来的日期键必须已按北京自然日归并（一天一条），本函数只做连续性判定。
 */
export function consecutiveDayStreak(dayKeys: string[]): number {
  const days = Array.from(new Set(dayKeys)).sort();
  if (days.length === 0) return 0;

  let streak = 1;
  for (let i = days.length - 1; i > 0; i -= 1) {
    const cur = Date.parse(`${days[i]}T00:00:00.000Z`);
    const prev = Date.parse(`${days[i - 1]}T00:00:00.000Z`);
    if (Number.isNaN(cur) || Number.isNaN(prev)) break;
    if (cur - prev !== DAY_MS) break;
    streak += 1;
  }
  return streak;
}

/** 发奖失败后的退避间隔：1 分钟 → 5 分钟 → 15 分钟 → 1 小时 → 之后每 6 小时 */
export function rewardRetryDelayMs(attempts: number): number {
  const ladder = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];
  const index = Math.max(0, attempts - 1);
  return (index < ladder.length ? ladder[index] : undefined) ?? 6 * 60 * 60 * 1000;
}

/** 补偿任务的领取租期：领取后 2 分钟内其它实例不会重复处理同一条任务 */
export const REWARD_CLAIM_LEASE_MS = 2 * 60 * 1000;

/* ---------------- 邀请码 ---------------- */

/** 生成 8 位随机邀请码（不含有用户 ID，可安全对外分享） */
export function generateInviteCode(): string {
  const bytes = randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i += 1) {
    const byte = bytes[i] ?? 0;
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

/** 取得用户专属邀请码；没有则生成并写库（碰撞自动重试，最多 3 次） */
export async function ensureInviteCode(db: InviteTxClient, userId: string): Promise<string> {
  const existing = await db.user.findUnique({
    where: { id: userId },
    select: { inviteCode: true },
  });
  const existingCode = existing && (existing.inviteCode as string | null);
  if (existingCode) return existingCode;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const code = generateInviteCode();
    try {
      const updated = await db.user.update({
        where: { id: userId },
        data: { inviteCode: code },
        select: { inviteCode: true },
      });
      return updated.inviteCode as string;
    } catch {
      // 唯一索引碰撞：换一个码重试
    }
  }
  throw new Error('邀请码生成失败，请稍后重试');
}

/* ---------------- 会员发放（统一入口，供邀请/未来兑换复用） ---------------- */

export interface VipGrantResult {
  beforeExpireAt: Date | null;
  afterExpireAt: Date;
}

/**
 * 发放会员时长（必须在事务内调用）：
 *   - 查现有最晚有效会员到期时间；无则从 now 起算
 *   - 新增一条 membership UserEntitlement（不修改既有权益行，绝不缩短原期限）
 *   - 写 vip_grant_logs 流水（唯一约束兜底防重复发奖）
 * @param role 邀请场景的发放角色；payment/redeem 传 null，月度邀请额度不会统计到
 */
export async function grantVipMembership(
  tx: InviteTxClient,
  userId: string,
  source: 'invite' | 'redeem' | 'payment',
  relatedRecordId: string,
  days: number,
  now: Date,
  role: InviteGrantRole | null = null,
): Promise<VipGrantResult> {
  const current = await tx.userEntitlement.findFirst({
    where: {
      userId,
      type: 'membership',
      status: 'active',
      expiresAt: { gt: now },
    },
    orderBy: [{ expiresAt: 'desc' }],
    select: { expiresAt: true },
  });

  const base: Date = current ? (current.expiresAt as Date) : now;
  const after = new Date(base.getTime() + days * DAY_MS);

  await tx.userEntitlement.create({
    data: {
      userId,
      type: 'membership',
      source,
      status: 'active',
      startsAt: base,
      expiresAt: after,
    },
  });

  await tx.vipGrantLog.create({
    data: {
      userId,
      source,
      relatedRecordId,
      role,
      days,
      beforeExpireAt: current ? (current.expiresAt as Date) : null,
      afterExpireAt: after,
    },
  });

  return { beforeExpireAt: current ? (current.expiresAt as Date) : null, afterExpireAt: after };
}

/* ---------------- 邀请进度 ---------------- */

export interface CheckInTriggerResult {
  /** 是否命中一条进行中的邀请任务 */
  matched: boolean;
  /** 当前有效打卡天数（完成后为终值 3） */
  validDaysCount: number;
  /** 本次是否触发了发奖 */
  rewarded: boolean;
  /** 任务是否刚被标记过期 */
  expired: boolean;
}

/**
 * 有效游戏使用后的进度更新入口（由 POST /records 成功创建且凭证已验证后调用）：
 *   - 找到该用户作为新人的 pending 邀请任务
 *   - 使用时间超过任务截止 → 任务过期（进度封存）
 *   - 统计 [boundAt, deadlineAt] 内「已验证参与凭证」的北京自然日，再算连续天数
 *   - 连续满 3 天 → 事务内抢占完成 + 入队发奖任务（并发安全）
 */
export async function registerCheckInForInvite(
  db: InviteTxClient,
  inviteeId: string,
  playedAt: Date,
): Promise<CheckInTriggerResult> {
  const invite = await db.inviteRecord.findFirst({
    where: { inviteeId, status: 'pending' },
  });
  if (!invite) {
    return { matched: false, validDaysCount: 0, rewarded: false, expired: false };
  }

  if (playedAt.getTime() > (invite.deadlineAt as Date).getTime()) {
    await db.inviteRecord.updateMany({
      where: { id: invite.id as string, status: 'pending' },
      data: { status: 'expired' },
    });
    return { matched: true, validDaysCount: invite.validDaysCount as number, rewarded: false, expired: true };
  }

  // 只统计服务端签发的、已验证的活动参与凭证（activity_records 可被伪造，不再作为依据）
  const days = await getInviteOps(db).session.listVerifiedDays(
    inviteeId,
    invite.boundAt as Date,
    invite.deadlineAt as Date,
  );
  const validDaysCount = consecutiveDayStreak(days);

  if (validDaysCount < INVITE_REQUIRED_DAYS) {
    if (validDaysCount !== (invite.validDaysCount as number)) {
      await db.inviteRecord.update({
        where: { id: invite.id as string },
        data: { validDaysCount },
      });
    }
    return { matched: true, validDaysCount, rewarded: false, expired: false };
  }

  const result = await completeInviteAndReward(db, String(invite.id), validDaysCount);
  return { matched: true, validDaysCount, rewarded: result.rewarded, expired: false };
}

/**
 * 对邀请人 users 行加排他行锁（必须在事务内、且在统计月度额度之前调用）。
 *
 * 为什么必须锁：额度判定是「统计当月已发次数 → 决定是否发放」的读后写逻辑。
 * MySQL 默认 REPEATABLE READ 下两个不同好友并发达标时会各自读到旧计数，双双发放，
 * 使邀请人当月发出 4 次奖励。SELECT ... FOR UPDATE 让同一邀请人的发奖事务串行化：
 * 后到的事务阻塞到前一个事务提交，随后读到已提交的最新计数，超发窗口被消除。
 *
 * 锁的是邀请人（不是被邀请人）：并发冲突的根源是同一个邀请人的月度额度。
 */
export async function lockInviterRow(tx: InviteTxClient, inviterId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${inviterId} FOR UPDATE`;
}

export interface InviteRewardOutcome {
  /** 邀请人是否获得 7 天会员（受月度额度约束） */
  rewarded: boolean;
  /** 被邀请人是否获得 7 天会员（与邀请人额度无关） */
  inviteeRewarded?: boolean;
  /** 任务已完成但发奖未成功（失败待补偿重试） */
  deferred: boolean;
  /** 按规则不发放的原因（如 monthly_limit） */
  skipReason?: string;
  /** 失败原因（仅 deferred 为 true 时有值） */
  error?: string;
}

/**
 * 阶段一：完成任务（事务内：锁邀请人 → 抢占 pending→completed → 入队发奖任务）。
 *
 * 为什么不把发奖塞进同一个事务：发奖失败会把「任务已完成」一起回滚，用户下次不打卡
 * 就永久拿不到奖励（原 P6 缺陷）。拆成两步后，完成状态一定落库，发奖失败留下可重试任务。
 */
export async function completeInviteAndReward(
  db: InviteTxClient,
  inviteRecordId: string,
  validDaysCount: number,
): Promise<InviteRewardOutcome> {
  const now = new Date();
  const claimed = await db.$transaction(async (tx) => {
    const invite = await tx.inviteRecord.findFirst({
      where: { id: inviteRecordId },
      select: { inviterId: true },
    });
    if (!invite) return null;
    const inviterId = invite.inviterId as string;

    // 事务内第一条加锁语句：同一邀请人的并发完成/发奖在此排队
    await lockInviterRow(tx, inviterId);

    // 只有仍处于 pending 的任务能完成；并发/重复触发直接退出（不会重复入队）
    const claim = await tx.inviteRecord.updateMany({
      where: { id: inviteRecordId, status: 'pending' },
      data: { status: 'completed', validDaysCount, rewardedAt: now },
    });
    if (claim.count === 0) return null;

    // 完成状态与「待发奖任务」同一事务提交：进程崩在发奖前也不会丢任务
    await getInviteOps(tx).rewardTask.enqueue(inviteRecordId, inviterId, now);
    return { inviterId };
  });

  if (!claimed) return { rewarded: false, deferred: false };
  return grantInviteReward(db, inviteRecordId, claimed.inviterId);
}

/**
 * 阶段二：发奖（独立事务 + 邀请人行锁 + 流水唯一约束）。
 *
 * 发放对象为**双方各 7 天**（产品规则，与小程序/后台文案一致）：
 *   - 邀请人：受每月 3 次额度约束；超额时记 monthly_limit，本条不发但任务仍完成
 *   - 被邀请人：**不受邀请人额度影响**。额度是限制邀请人刷量的手段，不该惩罚新人；
 *     新人看到的是「完成就送 7 天」，若因邀请人额度满而被扣下，属于对用户的失信
 *
 * 幂等：
 *   - 已有该邀请记录对该用户的发放流水 → 跳过（重试/重复回调都安全，不会加两次天数）
 *   - 双方用同一条 relatedRecordId + 不同 userId，命中 vip_grant_logs 的
 *     @@unique([relatedRecordId, userId])，两次发放互不干扰、各自只能成功一次
 *
 * 其余异常 → 任务标记 failed 并设置退避时间，不向调用方抛出。
 */
export async function grantInviteReward(
  db: InviteTxClient,
  inviteRecordId: string,
  inviterId: string,
  options?: { now?: Date },
): Promise<InviteRewardOutcome> {
  const taskOps = getInviteOps(db).rewardTask;
  const task = (await taskOps.listByInviteRecords([inviteRecordId]))[0] ?? null;
  const attempts = (task?.attempts ?? 0) + 1;
  const now = options?.now ?? new Date();

  try {
    const outcome = await db.$transaction(async (tx) => {
      // 与其它发奖事务串行化：月度额度判定必须读到已提交的最新计数
      await lockInviterRow(tx, inviterId);

      const invite = await tx.inviteRecord.findFirst({
        where: { id: inviteRecordId },
        select: { inviteeId: true },
      });
      const inviteeId = invite ? (invite.inviteeId as string) : '';

      /* ---------- 邀请人：受月度额度约束 ---------- */
      let inviterRewarded = false;
      let skipReason: string | null = null;

      const granted = await tx.vipGrantLog.count({
        where: { userId: inviterId, source: 'invite', relatedRecordId: inviteRecordId },
      });

      if (granted > 0) {
        inviterRewarded = true;
      } else {
        const month = shanghaiMonthRange(now);
        const usedThisMonth = await tx.vipGrantLog.count({
          where: {
            userId: inviterId,
            source: 'invite',
            role: 'inviter',
            createdAt: { gte: month.start, lt: month.end },
          },
        });

        if (usedThisMonth >= INVITE_MONTHLY_LIMIT) {
          await tx.inviteRecord.update({
            where: { id: inviteRecordId },
            data: { inviterRewarded: false, inviterSkipReason: 'monthly_limit' },
          });
          skipReason = 'monthly_limit';
        } else {
          // 已有会员从原到期时间顺延 7 天，不覆盖原有效期
          await grantVipMembership(tx, inviterId, 'invite', inviteRecordId, INVITE_REWARD_DAYS, now, 'inviter');
          await tx.inviteRecord.update({
            where: { id: inviteRecordId },
            data: { inviterRewarded: true, inviterSkipReason: null },
          });
          inviterRewarded = true;
        }
      }

      /* ---------- 被邀请人：与邀请人额度无关 ---------- */
      let inviteeRewarded = false;
      if (inviteeId) {
        const inviteeGranted = await tx.vipGrantLog.count({
          where: { userId: inviteeId, source: 'invite', relatedRecordId: inviteRecordId },
        });
        if (inviteeGranted === 0) {
          await grantVipMembership(tx, inviteeId, 'invite', inviteRecordId, INVITE_REWARD_DAYS, now, 'invitee');
        }
        inviteeRewarded = true;
      }

      return { inviterRewarded, inviteeRewarded, skipReason };
    });

    if (task) {
      await taskOps.mark(task.id, {
        // 任务语义是「邀请人奖励任务」（enqueue 时绑定 inviterId），状态只反映邀请人结果：
        // 邀请人被额度跳过时记 skipped，被邀请人是否已发由 vip_grant_logs(role=invitee) 追踪
        state: outcome.inviterRewarded ? 'success' : 'skipped',
        attempts,
        lastError: null,
        nextRetryAt: null,
      });
    }
    return {
      rewarded: outcome.inviterRewarded,
      inviteeRewarded: outcome.inviteeRewarded,
      deferred: false,
      skipReason: outcome.skipReason ?? undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (task) {
      await taskOps.mark(task.id, {
        state: 'failed',
        attempts,
        lastError: message.slice(0, 255),
        nextRetryAt: new Date(now.getTime() + rewardRetryDelayMs(attempts)),
      });
    }
    // 不抛出：打卡接口不能因为发奖失败而失败；任务已留痕，交由补偿重试
    return { rewarded: false, deferred: true, error: message };
  }
}

/**
 * 补偿扫描：把到期的待发奖/失败任务重新发一次。
 * 幂等由「流水唯一约束 + 任务状态」共同保证，多实例并发执行也不会重复加天数。
 */
export async function retryPendingInviteRewards(
  db: InviteTxClient,
  options?: { limit?: number; now?: Date },
): Promise<{ processed: number; rewarded: number; skipped: number; failed: number }> {
  const now = options?.now ?? new Date();
  const ops = getInviteOps(db);
  const due = await ops.rewardTask.listDue(now, options?.limit ?? 20);

  let rewarded = 0;
  let skipped = 0;
  let failed = 0;
  for (const task of due) {
    // 原子领取：多实例并发补偿时只有一方能继续处理同一条任务
    const claimed = await ops.rewardTask.claim(task.id, now, new Date(now.getTime() + REWARD_CLAIM_LEASE_MS));
    if (!claimed) continue;

    const outcome = await grantInviteReward(db, task.inviteRecordId, task.inviterId, { now });
    if (outcome.rewarded) rewarded += 1;
    else if (outcome.deferred) failed += 1;
    else skipped += 1;
  }
  return { processed: due.length, rewarded, skipped, failed };
}

/** 惰性过期：把截止时间已过的 pending 任务标记为 expired（info/progress 读取时调用） */
export async function expireOverdueInvites(db: InviteTxClient): Promise<void> {
  await db.inviteRecord.updateMany({
    where: { status: 'pending', deadlineAt: { lt: new Date() } },
    data: { status: 'expired' },
  });
}
