import type { FastifyInstance } from 'fastify';
import { healthRoutes } from './health.js';
import { publicActivityRoutes } from './public/activities.js';
import { publicAuthRoutes } from './public/auth.js';
import { publicBabyRoutes } from './public/baby.js';
import { publicFeedbackRoutes } from './public/feedback.js';
import { publicInviteRoutes } from './public/invite.js';
import { publicOrderRoutes } from './public/orders.js';
import { publicRedeemRoutes } from './public/redeem.js';
import { publicRecordRoutes } from './public/records.js';
import { publicThemeRoutes } from './public/themes.js';
import { registerUserAuth } from '../plugins/auth.js';
import { adminAuthRoutes } from './admin/auth.js';
import { adminUserRoutes } from './admin/users.js';
import { adminBabyRoutes } from './admin/babies.js';
import { adminActivityRoutes } from './admin/activities.js';
import { adminRecordRoutes } from './admin/records.js';
import { adminFeedbackRoutes } from './admin/feedback.js';
import { adminInviteRoutes } from './admin/invites.js';
import { adminOrderRoutes } from './admin/orders.js';
import { adminRedeemRoutes } from './admin/redeems.js';
import { adminMemberRoutes } from './admin/members.js';
import { registerAiReportRoutes } from '../lib/ai-report.js';

/**
 * 路由总装：
 *   /api/health                 健康检查
 *   /api/public/**              小程序用户端接口（无需登录或用户令牌）
 *   /api/admin/**               管理后台接口（独立 JWT 管理员认证）
 */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  // 用户令牌装饰器须在注册任何使用它的路由之前完成
  registerUserAuth(app);
  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(publicActivityRoutes, { prefix: '/api/public' });
  await app.register(publicAuthRoutes, { prefix: '/api/public' });
  await app.register(publicThemeRoutes, { prefix: '/api/public' });
  // 用户私有数据接口（宝宝档案 / 成长足迹 / 反馈），均以 JWT sub 作为唯一身份来源
  await app.register(publicBabyRoutes, { prefix: '/api/public' });
  await app.register(publicRecordRoutes, { prefix: '/api/public' });
  await app.register(publicFeedbackRoutes, { prefix: '/api/public' });
  await app.register(publicInviteRoutes, { prefix: '/api/public' });
  // 会员支付：商品、下单、主动查单、微信支付结果推送
  await app.register(publicOrderRoutes, { prefix: '/api/public' });
  // 兑换码：单次使用的会员时长码（需登录）
  await app.register(publicRedeemRoutes, { prefix: '/api/public' });
  // AI 小报 P2：独立用户授权 + Mock Provider；生产默认关闭
  await app.register(registerAiReportRoutes, { prefix: '/api/public' });
  await app.register(adminAuthRoutes, { prefix: '/api/admin' });
  // 管理后台只读查询接口（均要求管理员令牌）
  await app.register(adminUserRoutes, { prefix: '/api/admin' });
  await app.register(adminBabyRoutes, { prefix: '/api/admin' });
  await app.register(adminActivityRoutes, { prefix: '/api/admin' });
  await app.register(adminRecordRoutes, { prefix: '/api/admin' });
  await app.register(adminFeedbackRoutes, { prefix: '/api/admin' });
  await app.register(adminInviteRoutes, { prefix: '/api/admin' });
  await app.register(adminOrderRoutes, { prefix: '/api/admin' });
  await app.register(adminRedeemRoutes, { prefix: '/api/admin' });
  // 会员管理：会员状态/来源/权益记录查询 + 人工补偿入口（super_admin + 审计，不实际发放）
  await app.register(adminMemberRoutes, { prefix: '/api/admin' });
}
