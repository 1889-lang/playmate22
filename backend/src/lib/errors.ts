/** 业务错误基类：统一携带 HTTP 状态码与机器可读 code */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/** 数据库未配置（本地无 MySQL）或连接不可用 */
export class DatabaseUnavailableError extends AppError {
  constructor(
    message = '数据库未配置或暂不可用。本阶段数据库部署在服务器，本地不建库。',
    details?: unknown,
  ) {
    super(503, 'DATABASE_UNAVAILABLE', message, details);
    this.name = 'DatabaseUnavailableError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = '未登录或登录已过期') {
    super(401, 'UNAUTHORIZED', message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(message = '没有访问该资源的权限') {
    super(403, 'FORBIDDEN', message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends AppError {
  constructor(message = '资源不存在') {
    super(404, 'NOT_FOUND', message);
    this.name = 'NotFoundError';
  }
}

/** 参数校验失败（用于逐字段白名单等 zod/schema 无法直接表达的场景） */
export class ValidationError extends AppError {
  constructor(message = '请求参数校验失败', details?: unknown) {
    super(400, 'VALIDATION_ERROR', message, details);
    this.name = 'ValidationError';
  }
}
