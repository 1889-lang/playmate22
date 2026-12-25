import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { AppError, DatabaseUnavailableError, ForbiddenError, ValidationError } from './errors.js';
import { getPrisma } from './prisma.js';

export const AI_REPORT_POLICY_VERSION = '2026-12-03-ai-report-v1';
export const AI_REPORT_SCOPE = 'growth_report';

export interface AiReportConsent {
  userId: string;
  policyVersion: string;
  guardianConfirmed: boolean;
  status: string;
  grantedAt: Date | null;
  revokedAt: Date | null;
}

export interface AiConsentOps {
  get(userId: string): Promise<AiReportConsent | null>;
  grant(userId: string, policyVersion: string): Promise<AiReportConsent>;
  revoke(userId: string): Promise<AiReportConsent | null>;
}

export interface AiProviderInput {
  activityId: string;
  activityName: string;
  designPurpose: string;
  observation: string;
}

export interface AiProvider {
  generate(input: AiProviderInput, timeoutMs: number): Promise<{ growthNote: string }>;
}

/** 生产必须显式开启；测试通过 setter 注入，不读取任何真实密钥。 */
export function assertAiReportEnabled(): void {
  if (!env.AI_REPORT_ENABLED) {
    throw new AppError(503, 'AI_REPORT_DISABLED', 'AI 小报尚未开放，请继续使用本地陪伴小记');
  }
}

export function assertValidConsent(consent: AiReportConsent | null): asserts consent is AiReportConsent {
  if (!consent || consent.status !== 'active' || !consent.guardianConfirmed || !consent.grantedAt || consent.revokedAt) {
    throw new ForbiddenError('尚未获得有效的 AI 小报信息处理授权');
  }
  if (consent.policyVersion !== AI_REPORT_POLICY_VERSION) {
    throw new ForbiddenError('AI 小报授权协议已更新，请重新确认');
  }
}

/** 参数化 SQL 数据层：不依赖尚未生成的 Prisma Client 新模型。 */
export function createPrismaAiConsentOps(): AiConsentOps {
  return {
    async get(userId) {
      const prisma = getPrisma();
      const rows = await prisma.$queryRaw<AiReportConsent[]>(Prisma.sql`
        SELECT user_id AS userId, policy_version AS policyVersion,
               guardian_confirmed AS guardianConfirmed, status,
               granted_at AS grantedAt, revoked_at AS revokedAt
        FROM user_ai_report_consents WHERE user_id = ${userId} LIMIT 1
      `);
      return rows[0] ?? null;
    },
    async grant(userId, policyVersion) {
      const prisma = getPrisma();
      const now = new Date();
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO user_ai_report_consents
          (id, user_id, policy_version, guardian_confirmed, status, granted_at, revoked_at, created_at, updated_at)
        VALUES (${cuid()}, ${userId}, ${policyVersion}, true, 'active', ${now}, NULL, ${now}, ${now})
        ON DUPLICATE KEY UPDATE policy_version = ${policyVersion}, guardian_confirmed = true,
          status = 'active', granted_at = ${now}, revoked_at = NULL, updated_at = ${now}
      `);
      return (await this.get(userId))!;
    },
    async revoke(userId) {
      const prisma = getPrisma();
      await prisma.$executeRaw(Prisma.sql`
        UPDATE user_ai_report_consents SET status = 'revoked', revoked_at = ${new Date()}, updated_at = ${new Date()}
        WHERE user_id = ${userId}
      `);
      return this.get(userId);
    },
  };
}

function cuid(): string {
  return createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 25);
}

/** Mock 只生成陪伴提示，不复述、不推断观察，不声称宝宝达到任何能力。 */
export const mockAiProvider: AiProvider = {
  async generate(input, timeoutMs) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('AI_TIMEOUT')), timeoutMs);
      timer.unref();
      Promise.resolve().then(() => { clearTimeout(timer); resolve(); }).catch(reject);
    });
    const purpose = input.designPurpose || '一起轻松玩一会儿';
    return { growthNote: `这次「${input.activityName}」把重点放在${purpose}。跟着宝宝当下的反应来，想停就停。` };
  },
};

/** 免费额度耗尽：立即停止本次 AI 调用，由客户端回退 P1 本地文案。 */
export class AiQuotaExhaustedError extends AppError {
  constructor() {
    super(503, 'AI_REPORT_QUOTA_EXHAUSTED', 'AI 免费额度已用尽，已保留本地陪伴小记');
    this.name = 'AiQuotaExhaustedError';
  }
}

/** 百炼「免费额度用完即停」的唯一官方错误码；其余支付类错误一律按普通不可用处理。 */
const FREE_TIER_ONLY_CODE = 'allocationquota.freetieronly';

function isFreeTierOnly(body: Record<string, unknown>, raw: string): boolean {
  const errorObj = (body.error && typeof body.error === 'object') ? body.error as Record<string, unknown> : {};
  const codes = [body.code, errorObj.code].filter((v): v is string => typeof v === 'string');
  if (codes.some((code) => code.trim().toLowerCase() === FREE_TIER_ONLY_CODE)) return true;
  const texts = [body.message, errorObj.message, raw].filter((v): v is string => typeof v === 'string');
  return texts.some((text) => text.toLowerCase().includes(FREE_TIER_ONLY_CODE));
}

function unavailableError(): AppError {
  return new AppError(503, 'AI_REPORT_UNAVAILABLE', 'AI 文案暂不可用，已保留本地陪伴小记');
}

function modelContentToNote(content: string): string {
  const trimmed = content.trim();
  if (!trimmed) return '';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed.trim();
    if (parsed && typeof parsed === 'object' && typeof (parsed as { growthNote?: unknown }).growthNote === 'string') {
      return (parsed as { growthNote: string }).growthNote.trim();
    }
  } catch {
    // 非 JSON 响应按纯文本处理，不把原始响应写入日志。
  }
  return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

/**
 * OpenAI Chat Completions 兼容 Provider。
 * 百炼国内北京地域与后续硅基流动等免费模型均可通过服务端环境变量显式配置；
 * 本 Provider 不做模型/供应商自动切换，额度或付费错误立即抛出专用错误。
 */
export function createOpenAiCompatibleProvider(config: {
  baseUrl: string;
  apiKey: string;
  model: string;
  enableThinking?: boolean;
}): AiProvider {
  const endpoint = config.baseUrl.replace(/\/+$/, '') + (
    /\/chat\/completions$/.test(config.baseUrl.replace(/\/+$/, '')) ? '' : '/chat/completions'
  );

  return {
    async generate(input, timeoutMs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: config.model,
            stream: false,
            temperature: 0.2,
            max_completion_tokens: 160,
            ...(config.enableThinking === undefined ? {} : { enable_thinking: config.enableThinking }),
            messages: [
              {
                role: 'system',
                content:
                  '你是玩伴日历的中文陪伴小记助手。只输出一段温和、简短的陪伴提示，不超过60个汉字。不得描述宝宝已经做了什么，不得推断能力、发育或情绪，不得复述家长观察原文，不得出现AI、分析、里程碑、学会、掌握等词。',
              },
              {
                role: 'user',
                content: [
                  `活动名称：${input.activityName}`,
                  `活动设计目的：${input.designPurpose || '一起轻松玩一会儿'}`,
                  `家长观察原文（仅供理解，禁止复述）：${input.observation || '无'}`,
                ].join('\n'),
              },
            ],
          }),
          signal: controller.signal,
        });

        const raw = await response.text();
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
        } catch {
          // 非 JSON 响应只用于错误信号识别，不回显原文。
        }

        if (!response.ok) {
          // 只识别官方明确的 AllocationQuota.FreeTierOnly；402 等其它错误不得冒充额度耗尽。
          if (isFreeTierOnly(body, raw)) throw new AiQuotaExhaustedError();
          throw unavailableError();
        }

        const choices = body.choices;
        const first = Array.isArray(choices) ? choices[0] : undefined;
        const message = first && typeof first === 'object'
          ? (first as { message?: unknown }).message
          : undefined;
        const content = message && typeof message === 'object'
          ? (message as { content?: unknown }).content
          : undefined;
        if (typeof content !== 'string') throw unavailableError();
        return { growthNote: modelContentToNote(content) };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw unavailableError();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const FORBIDDEN_OUTPUT = [
  /明显领先|发育迟缓|发育评估|诊断|治疗|自闭|多动|智力|里程碑|掌握|学会|已经能|达标|进步显著|突破/i,
  /宝宝(?:笑|哭|坐|爬|走|说|指|抓|拿|拍|回应|模仿|喜欢|专注|主动)/,
];

/** 输出结构与质量闸门：任何不温和/虚构/判断性表达一律拒绝。 */
export function validateGrowthNote(value: unknown): string {
  if (typeof value !== 'string') throw new ValidationError('AI 返回结构不正确');
  const note = value.trim();
  if (note.length < 8 || note.length > 120) throw new ValidationError('AI 文案长度不符合要求');
  if (/[<>{}]|\b(?:prompt|system|api[_ -]?key)\b/i.test(note) || FORBIDDEN_OUTPUT.some((re) => re.test(note))) {
    throw new ValidationError('AI 文案包含不适宜内容');
  }
  return note;
}

const hits = new Map<string, number[]>();
export function checkAiRateLimit(userId: string, now = Date.now()): void {
  const recent = (hits.get(userId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= 5) throw new AppError(429, 'AI_REPORT_RATE_LIMIT', '请求有点频繁，请稍后再试');
  recent.push(now);
  hits.set(userId, recent);
}

export function hashUserId(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 12);
}

let testConsentOps: AiConsentOps | null = null;
let testProvider: AiProvider | null = null;
export function __setAiReportDepsForTest(ops: AiConsentOps | null, provider: AiProvider | null): void {
  testConsentOps = ops;
  testProvider = provider;
  hits.clear();
}
export function consentOps(): AiConsentOps {
  if (testConsentOps) return testConsentOps;
  try { return createPrismaAiConsentOps(); } catch { throw new DatabaseUnavailableError(); }
}
export function provider(): AiProvider {
  if (testProvider) return testProvider;
  if (env.AI_REPORT_PROVIDER === 'mock') return mockAiProvider;
  if (!env.AI_REPORT_API_BASE_URL || !env.AI_REPORT_API_KEY || !env.AI_REPORT_MODEL) {
    throw new AppError(503, 'AI_REPORT_PROVIDER_NOT_CONFIGURED', 'AI Provider 服务配置不完整');
  }
  // 只使用显式配置的一个 Provider；额度耗尽不切换到其它模型或供应商。
  return createOpenAiCompatibleProvider({
    baseUrl: env.AI_REPORT_API_BASE_URL,
    apiKey: env.AI_REPORT_API_KEY,
    model: env.AI_REPORT_MODEL,
    // 仅服务端显式配置时才发送思考参数；deepseek-v4.1-flash-1017 官方未确认支持，默认不发送。
    enableThinking: env.AI_REPORT_ENABLE_THINKING === undefined
      ? undefined
      : env.AI_REPORT_ENABLE_THINKING === '1',
  });
}

/** 响应来源标识只暴露 Provider 类型，不暴露 Key、模型内部价格或上游响应。 */
export function activeProviderSource(): 'mock' | 'bailian' | 'openai-compatible' {
  return testProvider ? 'mock' : env.AI_REPORT_PROVIDER;
}

export async function registerAiReportRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRoute', (routeOptions) => {
    if ((routeOptions.url ?? '').startsWith('/ai-report')) {
      routeOptions.logLevel = 'warn';
    }
  });

  app.get('/ai-report/consent', { preHandler: [app.authenticateUser] }, async (request) => {
    assertAiReportEnabled();
    const userId = (request.user as { sub: string }).sub;
    await assertActiveUser(userId);
    const consent = await consentOps().get(userId);
    let active = false;
    try { assertValidConsent(consent); active = true; } catch { /* 未授权或版本过期 */ }
    return { consent: consent ? { policyVersion: consent.policyVersion, active, grantedAt: consent.grantedAt, revokedAt: consent.revokedAt } : null, policyVersion: AI_REPORT_POLICY_VERSION, provider: activeProviderSource() };
  });

  app.put('/ai-report/consent', { preHandler: [app.authenticateUser] }, async (request) => {
    assertAiReportEnabled();
    const body = request.body as { policyVersion?: unknown; guardianConfirmed?: unknown } | undefined;
    if (!body || body.policyVersion !== AI_REPORT_POLICY_VERSION || body.guardianConfirmed !== true ||
        Object.keys(body).some((key) => !['policyVersion', 'guardianConfirmed'].includes(key))) {
      throw new ValidationError('授权参数不正确，请阅读并主动确认协议');
    }
    const userId = (request.user as { sub: string }).sub;
    await assertActiveUser(userId);
    const consent = await consentOps().grant(userId, AI_REPORT_POLICY_VERSION);
    return { consent: { policyVersion: consent.policyVersion, active: true, grantedAt: consent.grantedAt, revokedAt: null }, provider: activeProviderSource() };
  });

  app.post('/ai-report/consent/revoke', { preHandler: [app.authenticateUser] }, async (request) => {
    assertAiReportEnabled();
    const userId = (request.user as { sub: string }).sub;
    await assertActiveUser(userId);
    const consent = await consentOps().revoke(userId);
    return { consent: consent ? { policyVersion: consent.policyVersion, active: false, grantedAt: consent.grantedAt, revokedAt: consent.revokedAt } : null };
  });

  app.post('/ai-report/generate', { preHandler: [app.authenticateUser] }, async (request) => {
    assertAiReportEnabled();
    const body = request.body as { activityId?: unknown; observation?: unknown } | undefined;
    if (!body || typeof body.activityId !== 'string' || !/^act-\d{2,3}$/.test(body.activityId) ||
        (body.observation !== undefined && typeof body.observation !== 'string') ||
        Object.keys(body).some((key) => !['activityId', 'observation'].includes(key))) {
      throw new ValidationError('请求参数不正确');
    }
    const observation = typeof body.observation === 'string' ? body.observation.trim() : '';
    if (observation.length > 200) throw new ValidationError('观察内容不能超过200字');
    const userId = (request.user as { sub: string }).sub;
    await assertActiveUser(userId);
    assertValidConsent(await consentOps().get(userId));
    checkAiRateLimit(userId);

    // 活动可信字段只从服务端已审核活动读取，绝不接受客户端传入标题或设计目的。
    const activity = await getPrisma().activity.findUnique({
      where: { id: body.activityId },
      select: { id: true, title: true, subtitle: true, developmentalDomain: true, reviewStatus: true },
    });
    if (!activity || activity.reviewStatus !== 'approved') throw new ValidationError('活动不存在或尚未正式审核通过');
    // 不额外收集足迹 ID：只确认当前用户确有一条该活动的有效记录，避免无记录调用 AI。
    const record = await getPrisma().activityRecord.findFirst({
      where: { userId, activityId: activity.id },
      select: { id: true },
    });
    if (!record) throw new ValidationError('没有有效活动记录');
    const input: AiProviderInput = {
      activityId: activity.id,
      activityName: activity.title,
      designPurpose: [activity.developmentalDomain, activity.subtitle].filter(Boolean).join('；').slice(0, 160),
      observation,
    };
    const started = Date.now();
    try {
      const source = activeProviderSource();
      const result = await provider().generate(input, env.AI_REPORT_TIMEOUT_MS);
      const growthNote = validateGrowthNote(result.growthNote);
      request.log.warn({ event: 'ai_report_generated', userIdHash: hashUserId(userId), provider: source, latencyMs: Date.now() - started }, 'AI report generated');
      return { growthNote, source, policyVersion: AI_REPORT_POLICY_VERSION };
    } catch (error) {
      // 绝不记录 error.message、提示词、观察或上游响应，避免敏感内容进入日志。
      request.log.warn({ event: 'ai_report_failed', userIdHash: hashUserId(userId), provider: activeProviderSource(), latencyMs: Date.now() - started }, 'AI report failed');
      if (error instanceof AppError) throw error;
      throw new AppError(503, 'AI_REPORT_UNAVAILABLE', 'AI 文案暂不可用，已保留本地陪伴小记');
    }
  });
}

async function assertActiveUser(userId: string): Promise<void> {
  const user = await getPrisma().user.findUnique({ where: { id: userId }, select: { status: true } });
  if (!user || user.status !== 'active') throw new ForbiddenError('账号不可用');
}
