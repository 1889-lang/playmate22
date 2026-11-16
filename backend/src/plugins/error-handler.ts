import type { FastifyError, FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';

interface ErrorBody {
  code: string;
  message: string;
  requestId: string;
  details?: unknown;
}

/**
 * 统一错误处理：
 * - AppError（含 DatabaseUnavailableError）→ 按声明的状态码返回
 * - ZodError / Fastify schema 校验失败 → 400 VALIDATION_ERROR
 * - Prisma 已知错误 → 409 / 404 / 503
 * - 其他 → 500 INTERNAL_ERROR（不泄露堆栈给客户端）
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const base: ErrorBody = {
      code: 'INTERNAL_ERROR',
      message: '服务内部错误',
      requestId: request.id,
    };

    if (error instanceof AppError) {
      const body: ErrorBody = {
        code: error.code,
        message: error.message,
        requestId: request.id,
      };
      if (error.details !== undefined) body.details = error.details;
      return reply.code(error.statusCode).send(body);
    }

    if (error instanceof ZodError) {
      request.log.warn({ issues: error.issues }, 'zod validation failed');
      return reply.code(400).send({
        ...base,
        code: 'VALIDATION_ERROR',
        message: '请求参数校验失败',
        details: error.issues,
      });
    }

    // Fastify 基于 JSON Schema 的参数校验失败
    if (error.validation) {
      request.log.warn({ validation: error.validation }, 'schema validation failed');
      return reply.code(400).send({
        ...base,
        code: 'VALIDATION_ERROR',
        message: '请求参数校验失败',
        details: error.validation,
      });
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      request.log.error({ prismaCode: error.code }, 'prisma known error');
      if (error.code === 'P2002') {
        return reply
          .code(409)
          .send({ ...base, code: 'DUPLICATE_RESOURCE', message: '数据已存在，违反唯一约束' });
      }
      if (error.code === 'P2025') {
        return reply.code(404).send({ ...base, code: 'NOT_FOUND', message: '目标记录不存在' });
      }
      return reply.code(500).send(base);
    }

    if (error instanceof Prisma.PrismaClientInitializationError) {
      request.log.error({ err: error.message }, 'prisma initialization failed');
      return reply.code(503).send({
        ...base,
        code: 'DATABASE_UNAVAILABLE',
        message: '数据库暂不可用，请检查数据库是否已搭建并可连接',
      });
    }

    request.log.error({ err: error }, 'unhandled error');
    return reply.code(error.statusCode ?? 500).send(base);
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      code: 'ROUTE_NOT_FOUND',
      message: `接口不存在: ${request.method} ${request.url}`,
      requestId: request.id,
    });
  });
}
