import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /** 允许为空：本地未安装 MySQL 时，服务仍可启动，健康检查显示 not_configured */
  DATABASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z.string().default('2h'),
  /**
   * 微信小程序登录凭据：允许为空（开发/测试环境不必配置），
   * 未配置时登录接口返回明确的配置错误，绝不伪造登录成功。
   * 生产环境只能通过环境变量注入，禁止写入仓库。
   */
  WECHAT_APP_ID: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  WECHAT_APP_SECRET: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  /**
   * 微信虚拟支付（小程序米大师）配置，均可为空：
   *   - WECHAT_VPAY_OFFER_ID       MP 后台「虚拟支付 → 基本配置」中的 offerId
   *   - WECHAT_VPAY_APP_KEY        现网 AppKey（env=0 时使用）
   *   - WECHAT_VPAY_APP_KEY_SANDBOX 沙箱 AppKey（env=1 时使用）
   *   - WECHAT_VPAY_ENV            0=现网，1=沙箱
   * 未配置时下单接口返回 503 PAY_NOT_CONFIGURED，绝不伪造支付参数。
   */
  WECHAT_VPAY_OFFER_ID: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  WECHAT_VPAY_APP_KEY: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  WECHAT_VPAY_APP_KEY_SANDBOX: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  WECHAT_VPAY_ENV: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v === '1' ? 1 : 0)),
  /**
   * 内部测试账号白名单（体验会员商品 vip_test_1d 专用）。
   * 逗号或空格分隔的内部 users.id；留空表示无人可购买内部测试商品。
   * 不要把正式用户 id 写进来，也不要在代码里硬编码账号。
   */
  WECHAT_VPAY_TEST_USER_IDS: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  /**
   * 后台人工补偿发放开关（默认关闭）。当前阶段仅预留权限与审计框架，
   * 即使置 1 也不会实际发放权益（见 routes/admin/members.ts 的说明）。
   */
  ADMIN_COMPENSATION_ENABLED: z
    .string()
    .trim()
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  /**
   * dev 环境专用测试登录开关与密钥（见 routes/public/auth.ts 的 dev-login）。
   * 路由注册要求三者同时满足：NODE_ENV !== 'production' + ENABLED=true + TOKEN 非空。
   * 生产环境（NODE_ENV=production）无论配置什么都不注册该路由。
   * 密钥只在服务端使用，不写入仓库、不进入前端代码。
   */
  DEV_LOGIN_ENABLED: z
    .string()
    .trim()
    .optional()
    .transform((v) => v === 'true'),
  DEV_LOGIN_TOKEN: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : '')),
  /**
   * AI 小报：生产默认关闭；迁移完成并配置服务端 Provider 前不得开启。
   * provider 默认 mock；bailian 与 openai-compatible 共用同一 OpenAI Chat 协议，
   * 便于后续显式切换到硅基流动等兼容服务，但代码永不自动切换模型或供应商。
   */
  AI_REPORT_ENABLED: z.string().trim().optional(),
  AI_REPORT_PROVIDER: z.enum(['mock', 'bailian', 'openai-compatible']).default('mock'),
  AI_REPORT_API_BASE_URL: optionalText,
  AI_REPORT_API_KEY: optionalText,
  AI_REPORT_MODEL: optionalText,
  /**
   * 思考模式：仅对官方文档明确支持 enable_thinking 的模型才填 0/1。
   * 留空表示请求中不发送该参数；deepseek-v4.1-flash-1017 官方未确认支持，必须留空。
   */
  AI_REPORT_ENABLE_THINKING: optionalText.transform((v) => {
    if (v === undefined || v === '0' || v === '1') return v;
    throw new Error('AI_REPORT_ENABLE_THINKING 只能为 0、1 或留空');
  }),
  AI_REPORT_TIMEOUT_MS: z.coerce.number().int().min(100).max(10000).default(3000),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('[env] 环境变量校验失败:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const raw = parsed.data;
const isProd = raw.NODE_ENV === 'production';
const DEV_FALLBACK_SECRET = 'dev-only-jwt-secret-do-not-use-in-production-32';

if (raw.AI_REPORT_PROVIDER !== 'mock') {
  const missing: string[] = [];
  if (!raw.AI_REPORT_API_BASE_URL) missing.push('AI_REPORT_API_BASE_URL');
  if (!raw.AI_REPORT_API_KEY) missing.push('AI_REPORT_API_KEY');
  if (!raw.AI_REPORT_MODEL) missing.push('AI_REPORT_MODEL');
  if (missing.length > 0) {
    console.error(`[env] ${raw.AI_REPORT_PROVIDER} Provider 缺少配置: ${missing.join(', ')}`);
    process.exit(1);
  }
  try {
    new URL(raw.AI_REPORT_API_BASE_URL!);
  } catch {
    console.error('[env] AI_REPORT_API_BASE_URL 必须是完整 URL');
    process.exit(1);
  }
}

if (isProd && (!raw.JWT_SECRET || raw.JWT_SECRET.length < 32)) {
  console.error('[env] 生产环境必须配置 JWT_SECRET，且长度不少于 32 位');
  process.exit(1);
}

if (!isProd && !raw.JWT_SECRET) {
  console.warn('[env] 未配置 JWT_SECRET，开发环境使用内置临时密钥（生产环境会拒绝启动）');
}

export const env = {
  ...raw,
  JWT_SECRET: raw.JWT_SECRET && raw.JWT_SECRET.length > 0 ? raw.JWT_SECRET : DEV_FALLBACK_SECRET,
  AI_REPORT_ENABLED: raw.AI_REPORT_ENABLED === undefined ? !isProd : raw.AI_REPORT_ENABLED === 'true',
  isProd,
  isTest: raw.NODE_ENV === 'test',
} as const;

export type AppEnv = typeof env;
