/**
 * 活动参与凭证（P1）的规则与工具函数
 *
 * 设计目标：让「有效游戏使用」有服务端可信证据，而不是相信客户端提交的标题/时长。
 *
 * 流程：
 *   1. 用户点开活动（开始陪玩）→ 客户端 POST /api/public/activity-sessions
 *   2. 服务端签发凭证：记录 startedAt、活动设计时长下限 minSeconds、有效期 expiresAt
 *   3. 用户结束陪伴提交打卡 → POST /records 带上 sessionId
 *   4. 服务端按「真实经过时间」判定 verified，并在同一事务内消费凭证（只能消费一次）
 *   5. 邀请进度只统计 verified 凭证对应的自然日
 *
 * 安全边界（如实说明，不夸大）：
 *   - 能证明：该用户确实在该活动上停留了不短于活动设计下限的时间，且该凭证未被复用
 *   - 不能证明：用户逐条完成了活动步骤（小程序端没有逐步上报的强证据链）
 *   - 因此它把「每天一个 POST 就能刷奖励」抬高到「必须真实进入活动并停留足够时长」，
 *     配合单次消费、活动审核状态校验、用户绑定的凭证归属，伪造成本与风险显著提高
 */

import { randomBytes } from 'node:crypto';

/** 凭证有效期：进入活动后 2 小时内可以提交打卡 */
export const ACTIVITY_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

/** 活动 duration 无法解析时的兜底最短停留（秒）：仅用于防止「秒提交」 */
export const DEFAULT_MIN_ENGAGEMENT_SECONDS = 60;

/** 上限保护：即使活动时长写得离谱也不超过 60 分钟 */
const MAX_MIN_ENGAGEMENT_SECONDS = 60 * 60;

/**
 * 由活动自身的时长设计推导最短有效停留（秒）。
 *
 * 不自行编造产品阈值：取 activities.duration 的**下限**（如 "5-8分钟" → 5 分钟），
 * 只有无法解析时才退回 60 秒兜底，并在测试与报告中明确记录该兜底值。
 */
export function minEngagementSecondsForDuration(duration: string | null | undefined): number {
  const text = String(duration ?? '');
  const match = text.match(/(\d+)(?:\s*[-~－至]\s*(\d+))?/);
  const lower = match ? Number(match[1]) : Number.NaN;
  if (!Number.isFinite(lower) || lower <= 0) return DEFAULT_MIN_ENGAGEMENT_SECONDS;
  return Math.min(lower * 60, MAX_MIN_ENGAGEMENT_SECONDS);
}

/** 凭证 id（带前缀，便于日志与排查；不使用 cuid 以摆脱生成物依赖） */
export function newActivitySessionId(): string {
  return `pms_${randomBytes(12).toString('hex')}`;
}

/** 单条记录允许写入的最大分钟数（与接口 schema maximum 一致） */
export const MAX_RECORD_MINUTES = 600;

/**
 * 停留秒数 → 记录用的完整分钟数。
 *
 * 统一向下取整（90 秒 = 1 分钟，149 秒 = 2 分钟），不再四舍五入：
 * 四舍五入会把 30 秒算成 1 分钟、90 秒算成 2 分钟，与「实际陪伴」不符。
 * 0 秒返回 0（短时体验，由上层决定是否落库）。
 */
export function minutesFromElapsedSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(MAX_RECORD_MINUTES, Math.floor(seconds / 60));
}

/** 打卡记录 id：先于凭证消费生成，保证「消费成功 ⇔ 记录会写入同一个 id」 */
export function newActivityRecordId(): string {
  return `pmr_${randomBytes(12).toString('hex')}`;
}
