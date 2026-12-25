import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { env } from './config/env.js';
import { registerAdminAuth } from './plugins/auth.js';
import { registerErrorHandler } from './plugins/error-handler.js';
import { registerRoutes } from './routes/index.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.LOG_LEVEL === 'silent'
        ? false
        : {
            level: env.LOG_LEVEL,
            // 避免日志中出现凭据
            redact: [
              'req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]',
              'req.body', 'res.body', 'observation', 'growthNote'
            ],
            transport: env.isProd
              ? undefined
              : {
                  target: 'pino-pretty',
                  options: { translateTime: 'SYS:standard', ignore: 'pid,hostname' },
                },
          },
    trustProxy: true,
    disableRequestLogging: false,
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  });

  await app.register(jwt, {
    secret: env.JWT_SECRET,
    sign: { expiresIn: env.JWT_EXPIRES_IN },
  });

  registerAdminAuth(app);
  registerErrorHandler(app);
  await app.register(registerRoutes);

  return app;
}
