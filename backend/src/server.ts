import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { env } from './config/env.js';
import { disconnectPrisma, getPrisma, isDatabaseConfigured } from './lib/prisma.js';
import { retryPendingInviteRewards, type InviteTxClient } from './lib/invite.js';
import { retryPendingOrderGrants } from './lib/payment.js';

/**
 * 邀请发奖补偿轮询间隔。
 *
 * 为什么可以放心轮询：一条任务的处理权由「领取租期（next_retry_at）」原子抢占，
 * 重复发奖由 vip_grant_logs(related_record_id, user_id) 唯一约束兜底。
 * 因此多实例部署也不会重复加会员天数，不需要额外引入分布式调度组件。
 */
const REWARD_RETRY_INTERVAL_MS = 2 * 60 * 1000;

async function runInviteRewardRetry(app: FastifyInstance): Promise<void> {
  try {
    const result = await retryPendingInviteRewards(getPrisma() as unknown as InviteTxClient, { limit: 20 });
    if (result.processed > 0) {
      app.log.info(result, '邀请发奖补偿已执行');
    }
  } catch (error) {
    // 数据库不可用时不要刷屏：只记录一条错误，下一轮继续
    app.log.error({ err: error }, '邀请发奖补偿失败');
  }
}

/**
 * 会员订单发奖补偿：与邀请补偿同构，但订单任务独立在 purchases 表上。
 * 覆盖「支付成功但发奖失败 / 进程重启 / 通知丢失」三种情况：
 * 只有 grant_state 为 pending|failed 且租约到期的订单会被重新发放，
 * 重复发放由 vip_grant_logs(related_record_id, user_id) 唯一约束兜底。
 */
async function runOrderGrantRetry(app: FastifyInstance): Promise<void> {
  try {
    const result = await retryPendingOrderGrants(getPrisma() as unknown as InviteTxClient, { limit: 20 });
    if (result.processed > 0) {
      app.log.info(result, '会员订单发奖补偿已执行');
    }
  } catch (error) {
    app.log.error({ err: error }, '会员订单发奖补偿失败');
  }
}

async function main(): Promise<void> {
  const app = await buildApp();

  try {
    await app.listen({ host: env.HOST, port: env.PORT });
    app.log.info(`playmate22-backend 已启动: http://${env.HOST}:${env.PORT}/api/health`);
  } catch (error) {
    app.log.error({ err: error }, '服务启动失败');
    process.exit(1);
  }

  // 发奖补偿定时器：unref 保证进程退出时不被它挂住；未配置数据库时不起（避免空转报错）
  const retryTimer = isDatabaseConfigured()
    ? setInterval(() => {
        void runInviteRewardRetry(app);
        void runOrderGrantRetry(app);
      }, REWARD_RETRY_INTERVAL_MS)
    : null;
  retryTimer?.unref();

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, '收到退出信号，开始优雅关闭');
    if (retryTimer) clearInterval(retryTimer);
    try {
      await app.close();
      await disconnectPrisma();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, '优雅关闭失败');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
