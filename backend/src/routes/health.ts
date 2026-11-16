import type { FastifyInstance } from 'fastify';
import { env } from '../config/env.js';
import { getPrisma, isDatabaseConfigured } from '../lib/prisma.js';

type DatabaseState = 'up' | 'down' | 'not_configured';

/**
 * GET /api/health
 * 健康检查：不依赖数据库也能返回 200，但会如实报告数据库状态。
 */
export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/health',
    {
      schema: {
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              service: { type: 'string' },
              version: { type: 'string' },
              env: { type: 'string' },
              uptimeSeconds: { type: 'number' },
              database: { type: 'string' },
              timestamp: { type: 'string' },
            },
            required: ['status', 'service', 'version', 'env', 'uptimeSeconds', 'database', 'timestamp'],
          },
        },
      },
    },
    async (request) => {
      let database: DatabaseState = 'not_configured';

      if (isDatabaseConfigured()) {
        try {
          await getPrisma().$queryRaw`SELECT 1`;
          database = 'up';
        } catch (error) {
          database = 'down';
          request.log.warn({ err: error }, 'database health probe failed');
        }
      }

      return {
        status: 'ok',
        service: 'playmate22-backend',
        version: '0.1.0',
        env: env.NODE_ENV,
        uptimeSeconds: Math.round(process.uptime()),
        database,
        timestamp: new Date().toISOString(),
      };
    },
  );
}
