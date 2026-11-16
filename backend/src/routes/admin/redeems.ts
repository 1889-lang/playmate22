import type { FastifyInstance, FastifyReply } from 'fastify';
import { getPrisma } from '../../lib/prisma.js';
import { listQuerySchema, parsePagination } from '../../lib/pagination.js';
import type { InviteTxClient } from '../../lib/invite.js';
import { getRedeemOps } from '../../lib/redeem-data.js';
import { getRedeemAdminOps } from '../../lib/redeem-admin-data.js';
import { createRedeemBatch, disableRedeemCode } from '../../lib/redeem.js';

interface RedeemsQuery {
  status?: 'active' | 'used' | 'disabled';
  batch?: string;
  code?: string;
  page?: number;
  pageSize?: number;
}

interface RedemptionsQuery {
  keyword?: string;
  page?: number;
  pageSize?: number;
}

/** 导出单次上限（防止一次性拉全表；超过上限请分状态/分批导出） */
const EXPORT_MAX_ROWS = 10000;

/**
 * 管理端兑换码接口：
 *   GET  /api/admin/redeems                列表（分页 + 状态/批次/码过滤）
 *   GET  /api/admin/redeems/batches        批次汇总（按 batch 聚合各状态数量）
 *   GET  /api/admin/redeems/redemptions    核销记录（已核销码 + 会员发放流水）
 *   GET  /api/admin/redeems/export         CSV 导出（与列表同一过滤条件，码按列表口径打码）
 *   POST /api/admin/redeems                生成一批（count/days/note/batch），返回明文码一次
 *   POST /api/admin/redeems/:id/disable    停用（仅 active 可停）
 *
 * 说明：码只在生成响应里明文返回一次（供导出发放），之后列表不再展示完整码
 *       —— 这是发放凭证，后台只读不重发；无“手动标记已用”入口，状态只由兑换链路推进。
 */
export async function adminRedeemRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RedeemsQuery }>(
    '/redeems',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        status: { type: 'string', enum: ['active', 'used', 'disabled'] },
        batch: { type: 'string', minLength: 1, maxLength: 64 },
        code: { type: 'string', minLength: 1, maxLength: 32 },
      }),
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { status, batch, code } = request.query;

      const { rows, total } = await getRedeemOps(db).redeem.listForAdmin({
        status,
        batch: batch?.trim(),
        code: code?.trim().toUpperCase(),
        skip,
        take,
      });

      return {
        items: rows.map((row) => ({
          id: row.id,
          /** 已用/停用的码做部分打码展示，active 码保留完整以便核对 */
          code: row.status === 'active' ? row.code : maskCode(row.code),
          days: row.days,
          status: row.status,
          note: row.note,
          batch: row.batch,
          usedBy: row.usedBy,
          usedAt: row.usedAt,
          createdAt: row.createdAt,
        })),
        total,
        page,
        pageSize,
      };
    },
  );

  app.get<{ Querystring: RedemptionsQuery }>(
    '/redeems/batches',
    {
      preHandler: [app.authenticateAdmin],
      schema: { querystring: { type: 'object', additionalProperties: false } },
    },
    async () => {
      const db = getPrisma() as unknown as InviteTxClient;
      const stats = await getRedeemAdminOps(db).batchStats();
      return {
        items: stats.map((s) => ({
          batch: s.batch,
          total: s.total,
          active: s.active,
          used: s.used,
          disabled: s.disabled,
          days: s.days,
          firstCreatedAt: s.firstCreatedAt,
          lastCreatedAt: s.lastCreatedAt,
        })),
      };
    },
  );

  app.get<{ Querystring: RedemptionsQuery }>(
    '/redeems/redemptions',
    {
      preHandler: [app.authenticateAdmin],
      schema: listQuerySchema({
        keyword: { type: 'string', minLength: 1, maxLength: 64 },
      }),
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { rows, total } = await getRedeemAdminOps(db).listRedemptions({
        keyword: request.query.keyword?.trim() || undefined,
        skip,
        take,
      });
      return { items: rows, total, page, pageSize };
    },
  );

  app.get<{ Querystring: RedeemsQuery }>(
    '/redeems/export',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['active', 'used', 'disabled'] },
            batch: { type: 'string', minLength: 1, maxLength: 64 },
            code: { type: 'string', minLength: 1, maxLength: 32 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const { status, batch, code } = request.query;
      const { rows } = await getRedeemOps(db).redeem.listForAdmin({
        status,
        batch: batch?.trim(),
        code: code?.trim().toUpperCase(),
        skip: 0,
        take: EXPORT_MAX_ROWS,
      });

      // 与列表同口径：已用/停用打码，active 保留完整（导出即发放凭证口径）
      const header = '兑换码,天数,状态,批次,备注,兑换用户,兑换时间,创建时间';
      const lines = rows.map((row) =>
        [
          row.status === 'active' ? row.code : maskCode(row.code),
          String(row.days),
          statusLabel(row.status),
          row.batch ?? '',
          row.note ?? '',
          row.usedBy ?? '',
          row.usedAt ? row.usedAt.toISOString() : '',
          row.createdAt.toISOString(),
        ]
          .map(csvEscape)
          .join(','),
      );
      // BOM 让 Excel 正确识别 UTF-8
      const csv = '\uFEFF' + [header, ...lines].join('\r\n');

      const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
      return reply
        .type('text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="redeem-codes-${stamp}.csv"`)
        .send(csv);
    },
  );

  app.post<{ Body: { count: number; days: number; batch?: string; note?: string } }>(
    '/redeems',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['count', 'days'],
          properties: {
            count: { type: 'integer', minimum: 1, maximum: 200 },
            days: { type: 'integer', minimum: 1, maximum: 3650 },
            batch: { type: 'string', maxLength: 64 },
            note: { type: 'string', maxLength: 128 },
          },
        },
      },
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const { codes, inserted, skipped } = await createRedeemBatch(db, {
        count: request.body.count,
        days: request.body.days,
        batch: request.body.batch ?? null,
        note: request.body.note ?? null,
      });
      return { codes, inserted, skipped };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/redeems/:id/disable',
    {
      preHandler: [app.authenticateAdmin],
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          additionalProperties: false,
          properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request) => {
      const db = getPrisma() as unknown as InviteTxClient;
      const row = await disableRedeemCode(db, request.params.id);
      return {
        id: row?.id ?? request.params.id,
        status: row?.status ?? 'disabled',
      };
    },
  );
}

/** 打码：PM-AB2C-D3EF-GH45 → PM-AB2C-****-GH45 */
function maskCode(code: string): string {
  const parts = code.split('-');
  if (parts.length === 4) {
    return `${parts[0]}-${parts[1]}-****-${parts[3]}`;
  }
  return code.slice(0, 7) + '****';
}

function statusLabel(status: 'active' | 'used' | 'disabled'): string {
  return status === 'active' ? '可兑换' : status === 'used' ? '已核销' : '已作废';
}

/** CSV 字段转义：包含逗号/引号/换行时加引号并转义内部引号 */
function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}
