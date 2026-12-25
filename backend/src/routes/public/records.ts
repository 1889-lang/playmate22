import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { getPrisma } from '../../lib/prisma.js';
import { AppError, ValidationError } from '../../lib/errors.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import type { UserJwtPayload } from '../../plugins/auth.js';
import { getInviteOps, type InviteOps, type RawSqlClient } from '../../lib/invite-data.js';
import { checkActivityAccess } from '../../lib/activity-pricing.js';
import {
  ACTIVITY_SESSION_TTL_MS,
  minEngagementSecondsForDuration,
  minutesFromElapsedSeconds,
  newActivityRecordId,
  newActivitySessionId,
} from '../../lib/activity-session.js';

interface RecordsQuery {
  page?: number;
  pageSize?: number;
  dateFrom?: string;
  dateTo?: string;
}

interface RecordBody {
  activityId?: string | null;
  activityTitle: string;
  durationMinutes?: number | null;
  totalCount?: number | null;
  mood?: string | null;
  coverImage?: string | null;
  playedAt?: string | null;
  legacyId?: string | null;
  /** 服务端签发的活动参与凭证（P1）：带上才可能被判定为「有效游戏使用」 */
  sessionId?: string | null;
  /** 客户端本次计时秒数：仅用于把服务端推算结果收敛到「真实停留」以内，不能放大 */
  elapsedSeconds?: number | null;
}

/** 小程序打卡记录返回字段：不含 userId（用户只能看到自己的数据） */
const RECORD_SELECT = {
  id: true,
  activityId: true,
  activityTitle: true,
  durationMinutes: true,
  totalCount: true,
  mood: true,
  coverImage: true,
  playedAt: true,
  legacyId: true,
  createdAt: true,
} as const;

/** 本地足迹 ID 形如 footprint_169xxxx / seed-1，作为幂等键 */
const LEGACY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** playedAt 允许的最大提前量（防止客户端时钟轻微超前后写入未来时间） */
const FUTURE_TOLERANCE_MS = 10 * 60 * 1000;

/**
 * 小程序成长足迹接口（需用户令牌）：
 *   POST /api/public/activity-sessions  签发活动参与凭证（服务端可信的「开始参与」信号）
 *   GET  /api/public/records            本人记录列表（按 playedAt 倒序，分页）
 *   POST /api/public/records            新增打卡记录（legacyId 幂等，重复提交不产生重复记录）
 *
 * 边界：
 *   - userId 只取自 JWT sub，查询条件强制包含 userId，无法读取他人记录
 *   - 不改写历史数据：activityTitle 原样保存；activityId 关联不到时写 null 而不是伪造
 *   - 不提供删除/修改接口（后端当前无该能力，管理后台也只有只读列表）
 *   - P1：带 sessionId 的打卡才可能被判定 verified（有效游戏使用）；不带凭证的记录
 *     仍然可以正常写入（游客历史迁移、旧版本客户端）。邀请奖励自 2026-11-20 起改为
 *     绑定成功即发，与打卡/凭证无关
 */
export async function publicRecordRoutes(app: FastifyInstance): Promise<void> {
  /** 活动凭证 / 发奖任务的 SQL 访问层（生成物未含这两张表的委托） */
  const inviteOps = (): InviteOps => getInviteOps(getPrisma() as unknown as RawSqlClient);

  /**
   * 签发活动参与凭证：用户点开活动（开始陪玩）时调用。
   *   - 活动必须真实存在且审核通过（reviewStatus=approved），否则拒绝
   *   - 同一用户同一活动已有未消费、未过期的凭证时直接复用，避免凭证堆积
   *   - 最短有效停留由活动自身 duration 下限推导（见 lib/activity-session.ts）
   */
  app.post<{ Body: { activityId?: string; fresh?: boolean } }>(
    '/activity-sessions',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['activityId'],
          properties: {
            activityId: { type: 'string', minLength: 1, maxLength: 16 },
            /**
             * true = 用户真正点击「开始陪伴」，必须签发全新凭证。
             * 不传则沿用旧行为（复用未消费凭证），兼容旧版本客户端。
             */
            fresh: { type: 'boolean' },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const userId = payload.sub;
      const activityId = String(request.body.activityId ?? '').trim();
      if (!activityId) throw new ValidationError('activityId 不能为空');

      const prisma = getPrisma();
      const activity = await prisma.activity.findUnique({
        where: { id: activityId },
        select: { id: true, duration: true, reviewStatus: true },
      });
      if (!activity) throw new AppError(404, 'ACTIVITY_NOT_FOUND', '活动不存在');
      if (activity.reviewStatus !== 'approved') {
        throw new AppError(403, 'ACTIVITY_NOT_AVAILABLE', '活动未通过安全审核，暂不能参与');
      }

      // 收费权限：与详情接口共用同一套判定（免费 / 会员专享 / 付费主题）
      // 直接调用本接口也无法绕过：非会员拿不到 vip 活动的凭证
      const access = await checkActivityAccess(prisma, userId, activity.id, activity.reviewStatus);
      if (!access.allowed && access.code) {
        throw new AppError(403, access.code, access.message);
      }

      const ops = inviteOps();
      const now = new Date();
      // 开始陪伴：不复用旧凭证。旧凭证的 startedAt 是「上次打开」的时间，
      // 复用它会把两次陪伴之间的间隔算进本次时长（实测出现 100 分钟的记录）。
      if (request.body.fresh !== true) {
        const existing = await ops.session.findOpen(userId, activity.id, now);
        if (existing) {
          return {
            sessionId: existing.id,
            activityId: existing.activityId,
            startedAt: existing.startedAt,
            expiresAt: existing.expiresAt,
            minSeconds: existing.minSeconds,
            reused: true,
          };
        }
      }

      const minSeconds = minEngagementSecondsForDuration(activity.duration);
      const expiresAt = new Date(now.getTime() + ACTIVITY_SESSION_TTL_MS);
      const sessionId = newActivitySessionId();
      await ops.session.create({
        id: sessionId,
        userId,
        activityId: activity.id,
        startedAt: now,
        expiresAt,
        minSeconds,
      });

      return {
        sessionId,
        activityId: activity.id,
        startedAt: now,
        expiresAt,
        minSeconds,
        reused: false,
      };
    },
  );
  app.get<{ Querystring: RecordsQuery }>(
    '/records',
    {
      preHandler: [app.authenticateUser],
      schema: listQuerySchema({
        dateFrom: { type: 'string', maxLength: 32 },
        dateTo: { type: 'string', maxLength: 32 },
      }),
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const prisma = getPrisma();
      const { page, pageSize, skip, take } = parsePagination(request.query);

      const playedAt: Prisma.DateTimeFilter = {
        ...(request.query.dateFrom ? { gte: new Date(request.query.dateFrom) } : {}),
        ...(request.query.dateTo ? { lte: new Date(request.query.dateTo) } : {}),
      };

      const where: Prisma.ActivityRecordWhereInput = {
        userId: payload.sub,
        ...(request.query.dateFrom || request.query.dateTo ? { playedAt } : {}),
      };

      const [items, total] = await Promise.all([
        prisma.activityRecord.findMany({
          where,
          orderBy: [{ playedAt: 'desc' }, { id: 'asc' }],
          skip,
          take,
          select: RECORD_SELECT,
        }),
        prisma.activityRecord.count({ where }),
      ]);

      return { items, total, page, pageSize };
    },
  );

  app.post<{ Body: RecordBody }>(
    '/records',
    {
      preHandler: [app.authenticateUser],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['activityTitle'],
          properties: {
            activityId: { type: ['string', 'null'], maxLength: 16 },
            activityTitle: { type: 'string', minLength: 1, maxLength: 120 },
            durationMinutes: { type: ['integer', 'null'], minimum: 0, maximum: 600 },
            totalCount: { type: ['integer', 'null'], minimum: 0, maximum: 999 },
            mood: { type: ['string', 'null'], maxLength: 64 },
            coverImage: { type: ['string', 'null'], maxLength: 255 },
            playedAt: { type: ['string', 'null'], maxLength: 32 },
            legacyId: { type: ['string', 'null'], maxLength: 64 },
            sessionId: { type: ['string', 'null'], maxLength: 48 },
            elapsedSeconds: { type: ['integer', 'null'], minimum: 0, maximum: 7200 },
          },
        },
      },
    },
    async (request) => {
      const payload = request.user as UserJwtPayload;
      const userId = payload.sub;
      const body: RecordBody = request.body;

      const title = String(body.activityTitle ?? '').trim();
      if (title === '') throw new ValidationError('activityTitle 不能为空');

      // 1) playedAt：缺省为服务器当前时间，非法格式明确报错，不静默兜底
      let playedAt = new Date();
      if (body.playedAt) {
        const parsed = new Date(body.playedAt);
        if (Number.isNaN(parsed.getTime())) throw new ValidationError('playedAt 不是有效时间');
        const now = Date.now();
        if (parsed.getTime() > now + 24 * 60 * 60 * 1000) {
          throw new ValidationError('playedAt 不能晚于当前时间');
        }
        playedAt = parsed.getTime() > now ? new Date(now) : parsed;
      }

      // 2) legacyId：可选的幂等键，格式受控，避免脏键污染唯一索引
      let legacyId: string | null = null;
      if (body.legacyId !== undefined && body.legacyId !== null && body.legacyId !== '') {
        const candidate = String(body.legacyId).trim();
        if (!LEGACY_ID_PATTERN.test(candidate)) throw new ValidationError('legacyId 格式非法');
        legacyId = candidate;
      }

      const prisma = getPrisma();

      // 3) 幂等：同一用户重复提交同一 legacyId，直接返回已存在记录
      if (legacyId) {
        const existing = await prisma.activityRecord.findUnique({
          where: { legacyId },
          select: { ...RECORD_SELECT, userId: true },
        });
        if (existing) {
          if (existing.userId !== userId) {
            // legacyId 全局唯一，撞到他人记录时明确拒绝，不静默覆盖
            throw new AppError(409, 'LEGACY_ID_CONFLICT', '该记录标识已被占用');
          }
          const { userId: _owner, ...record } = existing;
          return { record, duplicated: true };
        }
      }

      // 4) 参与凭证校验（P1）：只有带有效凭证、且真实停留达到活动设计下限的打卡才算「有效游戏使用」
      let verified = false;
      let verifiedActivityId: string | null = null;
      let verifiedTitle: string | null = null;
      let serverDurationMinutes: number | null = null;
      let presetRecordId: string | null = null;

      if (body.sessionId) {
        const ops = inviteOps();
        const session = await ops.session.findById(String(body.sessionId).trim());
        if (!session) throw new AppError(400, 'SESSION_INVALID', '参与凭证无效，请重新进入活动');
        if (session.userId !== userId) {
          throw new AppError(403, 'SESSION_FORBIDDEN', '参与凭证不属于当前用户');
        }
        if (session.consumedAt) {
          // 同一凭证重复提交：返回它写入的那条记录，绝不再产生第二条
          if (session.recordId) {
            const existed = await prisma.activityRecord.findUnique({
              where: { id: session.recordId },
              select: RECORD_SELECT,
            });
            if (existed) return { record: existed, duplicated: true, verified: session.verified };
          }
          throw new AppError(409, 'SESSION_USED', '该参与凭证已被使用');
        }
        if (body.activityId && String(body.activityId) !== session.activityId) {
          throw new ValidationError('参与凭证与活动不匹配');
        }

        // 服务端时钟为准：停留时长不由客户端上报，durationMinutes 由凭证推算。
        // 但凭证可能早于本次「开始陪伴」（历史版本会在浏览卡片时就签发），
        // 因此再用客户端本次计时秒数做一次「只减不增」的收敛：
        //   durationSeconds = min(服务端经过时间, 客户端计时)
        // 客户端上报得再大也不会超过服务端经过时间，无法伪造超长记录。
        const nowMs = Date.now();
        const serverElapsed = Math.max(0, Math.floor((nowMs - session.startedAt.getTime()) / 1000));
        const clientElapsed = typeof body.elapsedSeconds === 'number' && Number.isFinite(body.elapsedSeconds)
          ? Math.max(0, Math.floor(body.elapsedSeconds))
          : null;
        const elapsedSeconds = clientElapsed === null
          ? serverElapsed
          : Math.min(serverElapsed, clientElapsed);
        // 过期凭证：既不算「有效使用」，也不按时长折算——
        // 超过 2 小时的间隔通常是用户上次打开后就没再操作，折算会写出虚假的 100/120 分钟
        const expired = nowMs > session.expiresAt.getTime();
        verified = !expired && elapsedSeconds >= session.minSeconds;
        serverDurationMinutes = expired ? null : minutesFromElapsedSeconds(elapsedSeconds);

        const activity = await prisma.activity.findUnique({
          where: { id: session.activityId },
          select: { id: true, title: true, reviewStatus: true },
        });
        // 复核参与权限：凭证签发后活动可能改为会员专享或付费主题，
        // 收费方式变化不能被「旧凭证」绕过
        if (activity) {
          const access = await checkActivityAccess(
            prisma,
            userId,
            activity.id,
            activity.reviewStatus,
          );
          if (!access.allowed && access.code) {
            throw new AppError(403, access.code, access.message);
          }
        }
        verifiedActivityId = activity ? activity.id : null;
        verifiedTitle = activity ? activity.title : null;

        // 先消费凭证（并发下只有一个请求能成功），再用预生成的 id 写记录
        presetRecordId = newActivityRecordId();
        const consumed = await ops.session.consume(session.id, {
          consumedAt: new Date(nowMs),
          verified,
          elapsedSeconds,
          recordId: presetRecordId,
        });
        if (!consumed) {
          throw new AppError(409, 'SESSION_USED', '该参与凭证已被使用');
        }
      }

      // 5) activityId：带凭证时以凭证为准；否则仅在库里真实存在时写入，避免外键失败与伪造关联
      let activityId: string | null = verifiedActivityId;
      if (!body.sessionId && body.activityId) {
        const candidate = String(body.activityId);
        const found = await prisma.activity.findUnique({
          where: { id: candidate },
          select: { id: true, reviewStatus: true },
        });
        // 无凭证记录同样受收费权限约束：不能靠直接调接口给 vip/主题活动造打卡。
        // 唯一例外是本地历史足迹迁移（带 legacyId）：那是既有数据的搬运，不是本次参与，
        // 且 verified 恒为 false。邀请奖励已在绑定时发放，与此处凭证核验无关。
        if (found && !legacyId) {
          const access = await checkActivityAccess(
            prisma,
            userId,
            found.id,
            found.reviewStatus,
          );
          if (!access.allowed && access.code) {
            throw new AppError(403, access.code, access.message);
          }
        }
        activityId = found ? found.id : null;
      }

      const record = await prisma.activityRecord.create({
        data: {
          ...(presetRecordId ? { id: presetRecordId } : {}),
          userId,
          activityId,
          // 带凭证时标题取库内真实活动标题，不接受客户端自拟标题
          activityTitle: verifiedTitle ? String(verifiedTitle).slice(0, 120) : title,
          // 带凭证时长度只认服务端推算（含 0 = 不足 1 分钟），不接受客户端自报；
          // 凭证过期则记 null（未知时长），绝不写一个折算出来的大数字
          durationMinutes: body.sessionId
            ? serverDurationMinutes
            : (body.durationMinutes ?? null),
          totalCount: body.totalCount ?? null,
          mood: body.mood ?? null,
          coverImage: body.coverImage ?? null,
          playedAt,
          legacyId,
        },
        select: RECORD_SELECT,
      });

      // 邀请奖励已于绑定成功时立即发放（2026-11-20 最终规则），打卡不再触发邀请进度/发奖。
      // 活动参与凭证（activity_sessions）仍照常核验，用于会员权益等其它用途，不受影响。

      return { record, duplicated: false, verified };
    },
  );
}
