import { PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';
import { DatabaseUnavailableError } from './errors.js';

let client: PrismaClient | null = null;
let testClient: PrismaClient | null = null;

/** 是否配置了数据库连接串（本地未装 MySQL 时为 false） */
export function isDatabaseConfigured(): boolean {
  return Boolean(env.DATABASE_URL);
}

/**
 * 仅供自动化测试注入 Prisma 替身，用于验证查询参数构造与字段映射。
 * 生产代码不得调用；传入 null 可恢复默认真实客户端行为。
 */
export function __setPrismaForTest(fake: PrismaClient | null): void {
  testClient = fake;
}

/**
 * 懒加载 Prisma 客户端。
 * 未配置 DATABASE_URL 时抛出 503，避免服务启动即崩溃。
 */
export function getPrisma(): PrismaClient {
  if (testClient) return testClient;
  if (!env.DATABASE_URL) {
    throw new DatabaseUnavailableError();
  }
  if (!client) {
    client = new PrismaClient({
      log: env.isProd ? ['warn', 'error'] : ['warn', 'error'],
    });
  }
  return client;
}

export async function disconnectPrisma(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = null;
  }
}
