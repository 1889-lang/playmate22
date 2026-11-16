import type { FastifySchema } from 'fastify';

/** 分页默认值与上限（与 admin 端 usePagedList 的默认 pageSize=20 保持一致） */
export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export interface PaginationQuery {
  page?: number;
  pageSize?: number;
}

/** 分页参数 JSON Schema 片段，供各列表接口复用 */
export const paginationProps = {
  page: { type: 'integer', minimum: 1, default: DEFAULT_PAGE },
  pageSize: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE },
} as const;

/** 计算 skip/take，并回填实际生效的 page/pageSize */
export function parsePagination(query: PaginationQuery): {
  page: number;
  pageSize: number;
  skip: number;
  take: number;
} {
  const page = query.page ?? DEFAULT_PAGE;
  const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE;
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

/** 构造列表接口 querystring schema：统一 additionalProperties:false */
export function listQuerySchema(properties: Record<string, unknown>): FastifySchema {
  return {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { ...properties, ...paginationProps },
    },
  };
}
