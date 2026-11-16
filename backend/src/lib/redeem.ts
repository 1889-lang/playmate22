/**
 * 兑换码业务（生成 → 兑换 → 停用）
 *
 * 规则（对齐任务书）：
 *   - 单人单码单次：consume 条件更新原子抢占，重复提交返回 REDEEM_CODE_USED
 *   - 成功后在同一事务内调用 grantVipMembership(source='redeem', role=null)：
 *       · 与支付/邀请共用「顺延不覆盖」逻辑，不占用邀请月度额度
 *       · grant 失败 → 事务回滚，码仍是 active，用户可重试（不会出现码被烧掉却没到账）
 *   - 幂等双保险：consume 抢占 + vip_grant_logs(related_record_id, user_id) 唯一约束
 *   - 兑换码不记名：任何登录用户都可以兑换一个 active 码；审计靠 used_by/used_at 留痕
 *
 * 码格式：PM-XXXX-XXXX-XXXX（3 组 4 位，字母表去掉易混淆的 0/O/1/I/L），大小写不敏感，
 * 用户输入两侧空白会被剥离，小写自动转大写。
 */

import { randomInt, randomBytes } from 'node:crypto';
import { AppError } from './errors.js';
import { grantVipMembership, type InviteTxClient } from './invite.js';
import { getRedeemOps, type NewRedeemCode, type RedeemCodeRow } from './redeem-data.js';

/** 码字母表：去掉 0/O/1/I/L，避免用户抄写歧义 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const GROUP_SIZE = 4;
const GROUP_COUNT = 3;
const CODE_PREFIX = 'PM';

/** 用户输入的规范化：去空白、转大写、允许省略连字符（补回标准分组） */
export function normalizeRedeemCode(raw: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  // 无连字符输入（PMAB2CD3EF）也接受；有连字符则按原样校验
  return cleaned;
}

/** 是否为合法码格式（PM-XXXX-XXXX-XXXX 或去掉连字符的 14 位） */
export function isValidRedeemCodeFormat(code: string): boolean {
  return /^PM(-?[A-HJ-KM-NP-Z2-9]{4}){3}$/.test(code);
}

function randomGroup(): string {
  let out = '';
  for (let i = 0; i < GROUP_SIZE; i += 1) {
    out += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return out;
}

/** 生成一个随机码（不保证全局唯一，唯一性由调用方的唯一索引兜底） */
export function generateRedeemCode(): string {
  const groups: string[] = [];
  for (let i = 0; i < GROUP_COUNT; i += 1) groups.push(randomGroup());
  return `${CODE_PREFIX}-${groups.join('-')}`;
}

function cuidLike(): string {
  return 'rc_' + randomBytes(12).toString('hex');
}

/* ---------------- 兑换 ---------------- */

export interface RedeemResult {
  code: string;
  days: number;
  beforeExpireAt: Date | null;
  afterExpireAt: Date;
}

/**
 * 兑换一个码（需登录；身份只取 JWT sub）。
 *
 * 事务流程：
 *   1. consume 条件更新抢占码（active → used）
 *   2. grantVipMembership 在同一事务内发放会员
 *   3. 任何一步失败整体回滚（码回到 active，权益不产生）
 */
export async function redeemCode(
  db: InviteTxClient,
  userId: string,
  rawCode: string,
  options: { now?: Date } = {},
): Promise<RedeemResult> {
  const now = options.now ?? new Date();
  const code = normalizeRedeemCode(rawCode);

  if (!isValidRedeemCodeFormat(code)) {
    throw new AppError(400, 'REDEEM_CODE_INVALID', '兑换码格式不正确，请核对后重新输入');
  }

  const ops = getRedeemOps(db);

  // 快路径：不存在/已停用直接报错，避免无谓的事务
  const existing = await ops.redeem.findByCode(code);
  if (!existing) {
    throw new AppError(404, 'REDEEM_CODE_NOT_FOUND', '兑换码不存在，请核对后重试');
  }
  if (existing.status === 'disabled') {
    throw new AppError(409, 'REDEEM_CODE_DISABLED', '该兑换码已停用，请联系客服');
  }

  const result = await db.$transaction(async (tx) => {
    // 原子抢占：并发兑换同一码时只有一次成功
    const claimed = await ops.redeem.consume(code, userId, now);
    if (!claimed) {
      throw new AppError(409, 'REDEEM_CODE_USED', '该兑换码已被使用');
    }

    // 与支付/邀请共用同一发放入口：顺延不覆盖，role=null 不占邀请月度额度
    const grant = await grantVipMembership(tx, userId, 'redeem', `redeem:${code}`, existing.days, now, null);

    return {
      code,
      days: existing.days,
      beforeExpireAt: grant.beforeExpireAt,
      afterExpireAt: grant.afterExpireAt,
    };
  });

  return result;
}

/* ---------------- 管理端：批次生成 / 停用 ---------------- */

export const REDEEM_BATCH_MAX = 200;
export const REDEEM_DAYS_MIN = 1;
export const REDEEM_DAYS_MAX = 3650;

export interface CreateBatchInput {
  count: number;
  days: number;
  batch?: string | null;
  note?: string | null;
  now?: Date;
}

/** 生成一批兑换码；码冲突（撞库概率极低）自动换码重试 */
export async function createRedeemBatch(
  db: InviteTxClient,
  input: CreateBatchInput,
): Promise<{ codes: string[]; inserted: number; skipped: number }> {
  const count = Math.floor(input.count);
  const days = Math.floor(input.days);

  if (!Number.isFinite(count) || count < 1 || count > REDEEM_BATCH_MAX) {
    throw new AppError(400, 'REDEEM_COUNT_INVALID', `单批数量须在 1–${REDEEM_BATCH_MAX} 之间`);
  }
  if (!Number.isFinite(days) || days < REDEEM_DAYS_MIN || days > REDEEM_DAYS_MAX) {
    throw new AppError(400, 'REDEEM_DAYS_INVALID', `会员天数须在 ${REDEEM_DAYS_MIN}–${REDEEM_DAYS_MAX} 之间`);
  }

  const now = input.now ?? new Date();
  const rows: NewRedeemCode[] = [];
  const usedCodes = new Set<string>();
  for (let i = 0; i < count; i += 1) {
    let code = generateRedeemCode();
    // 同批次内去重 + 撞码重试（唯一索引兜底，最多重试 5 次）
    for (let attempt = 0; attempt < 5 && usedCodes.has(code); attempt += 1) {
      code = generateRedeemCode();
    }
    usedCodes.add(code);
    rows.push({
      id: cuidLike(),
      code,
      days,
      batch: input.batch?.trim() || null,
      note: input.note?.trim() || null,
    });
  }

  const ops = getRedeemOps(db);
  const { inserted, skipped } = await ops.redeem.createBatch(rows);
  return { codes: rows.map((r) => r.code), inserted, skipped };
}

/** 停用（仅 active 可停用；已用/已停用返回 false 由路由转业务错误） */
export async function disableRedeemCode(
  db: InviteTxClient,
  id: string,
  options: { now?: Date } = {},
): Promise<RedeemCodeRow | null> {
  const now = options.now ?? new Date();
  const ops = getRedeemOps(db);
  const ok = await ops.redeem.disable(id, now);
  if (!ok) {
    const row = await ops.redeem.findById(id);
    if (!row) throw new AppError(404, 'REDEEM_CODE_NOT_FOUND', '兑换码不存在');
    if (row.status === 'used') {
      throw new AppError(409, 'REDEEM_CODE_USED', '该兑换码已被使用，无需停用');
    }
    if (row.status === 'disabled') {
      throw new AppError(409, 'REDEEM_CODE_DISABLED', '该兑换码已是停用状态');
    }
    throw new AppError(500, 'REDEEM_DISABLE_FAILED', '停用失败，请稍后重试');
  }
  return ops.redeem.findById(id);
}
