import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = 'test-secret-please-change-me-32-chars';
delete process.env.DATABASE_URL;

const { buildApp } = await import('../src/app.js');
const { __setPrismaForTest } = await import('../src/lib/prisma.js');
const {
  __setAiReportDepsForTest,
  AI_REPORT_POLICY_VERSION,
  AiQuotaExhaustedError,
  createOpenAiCompatibleProvider,
  mockAiProvider,
  validateGrowthNote,
} = await import('../src/lib/ai-report.js');
import type { AiConsentOps, AiReportConsent, AiProvider } from '../src/lib/ai-report.js';

function fakePrisma(activity: Record<string, unknown> | null = {
  id: 'act-11', title: '纸上声音', subtitle: '听觉探索', developmentalDomain: '感官认知', reviewStatus: 'approved',
}, hasRecord = true): PrismaClient {
  return {
    user: { findUnique: async () => ({ status: 'active' }) },
    activity: { findUnique: async () => activity },
    activityRecord: { findFirst: async () => hasRecord ? { id: 'record-1' } : null },
  } as unknown as PrismaClient;
}

function memoryConsent(): AiConsentOps {
  let row: AiReportConsent | null = null;
  return {
    async get() { return row; },
    async grant(userId, policyVersion) {
      row = { userId, policyVersion, guardianConfirmed: true, status: 'active', grantedAt: new Date(), revokedAt: null };
      return row;
    },
    async revoke() {
      if (row) row = { ...row, status: 'revoked', revokedAt: new Date() };
      return row;
    },
  };
}

const goodProvider: AiProvider = { async generate() { return { growthNote: '这次一起轻松玩一会儿，跟着宝宝当下的反应来，想停就停。' }; } };
async function withApp(provider: AiProvider, fn: (app: FastifyInstance, token: string) => Promise<void>): Promise<void> {
  __setPrismaForTest(fakePrisma());
  __setAiReportDepsForTest(memoryConsent(), provider);
  const app = await buildApp();
  try {
    const token = await app.jwt.sign({ sub: 'user-1', typ: 'user' });
    await fn(app, token);
  } finally {
    await app.close();
    __setPrismaForTest(null);
    __setAiReportDepsForTest(null, null);
  }
}
const headers = (token: string) => ({ authorization: `Bearer ${token}` });

async function withFetch(impl: typeof fetch, fn: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const providerInput = {
  activityId: 'act-11',
  activityName: '拉长音与小动物叫声',
  designPurpose: '语言交流；丰富听觉词汇',
  observation: '家长观察原文',
};

async function grant(app: FastifyInstance, token: string): Promise<void> {
  const res = await app.inject({ method: 'PUT', url: '/api/public/ai-report/consent', headers: headers(token), payload: { policyVersion: AI_REPORT_POLICY_VERSION, guardianConfirmed: true } });
  assert.equal(res.statusCode, 200);
}

test('有活动、有授权、有观察：Mock 全链路返回唯一 growthNote 且不回显观察', async () => {
  await withApp(goodProvider, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11', observation: '秘密观察内容' } });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.source, 'mock');
    assert.equal(typeof body.growthNote, 'string');
    assert.equal(body.growthNote.includes('秘密观察内容'), false);
    assert.deepEqual(Object.keys(body).sort(), ['growthNote', 'policyVersion', 'source']);
  });
});

test('有活动、有授权、无观察：仍只生成陪伴提示', async () => {
  await withApp(goodProvider, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(res.statusCode, 200);
    assert.equal(/宝宝(?:今天|主动|已经|学会|掌握)/.test(res.json().growthNote), false);
  });
});

test('有活动、无授权：403 且不调用 Provider', async () => {
  let calls = 0;
  await withApp({ async generate() { calls += 1; return { growthNote: '12345678' }; } }, async (app, token) => {
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(res.statusCode, 403);
    assert.equal(calls, 0);
  });
});

test('没有有效活动记录：活动未审核或无本人记录均400，不调用 Provider', async () => {
  let calls = 0;
  await withApp({ async generate() { calls += 1; return { growthNote: '12345678' }; } }, async (app, token) => {
    await grant(app, token);
    __setPrismaForTest(fakePrisma(null));
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-99' } });
    assert.equal(res.statusCode, 400);
    assert.equal(calls, 0);
    __setPrismaForTest(fakePrisma(undefined, false));
    const noRecord = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(noRecord.statusCode, 400);
    assert.equal(calls, 0);
  });
});

test('AI 超时或异常：503，不泄露错误原文', async () => {
  await withApp({ async generate() { throw new Error('secret observation timeout'); } }, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11', observation: 'secret' } });
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.includes('secret'), false);
    assert.equal(res.json().code, 'AI_REPORT_UNAVAILABLE');
  });
});

test('AI 异常结构：400 并拒绝', async () => {
  await withApp({ async generate() { return { growthNote: 123 as unknown as string }; } }, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(res.statusCode, 400);
  });
});

test('AI 虚构宝宝行为：400 并拒绝', async () => {
  await withApp({ async generate() { return { growthNote: '宝宝今天主动拍手回应，还学会了表达开心。' }; } }, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(res.statusCode, 400);
  });
});

test('AI 医学判断或夸大结论：400 并拒绝', async () => {
  await withApp({ async generate() { return { growthNote: '宝宝明显领先，发育评估结果非常好，已经达到里程碑。' }; } }, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(res.statusCode, 400);
  });
});

test('撤回授权后立即拒绝继续发送观察', async () => {
  await withApp(goodProvider, async (app, token) => {
    await grant(app, token);
    const revoked = await app.inject({ method: 'POST', url: '/api/public/ai-report/consent/revoke', headers: headers(token) });
    assert.equal(revoked.statusCode, 200);
    const res = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11', observation: '不应发送' } });
    assert.equal(res.statusCode, 403);
  });
});

test('未登录 401；客户端额外身份字段 400；每分钟最多5次', async () => {
  await withApp(goodProvider, async (app, token) => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/public/ai-report/consent' });
    assert.equal(anonymous.statusCode, 401);
    await grant(app, token);
    const extra = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11', userId: 'other', babyName: 'x' } });
    assert.equal(extra.statusCode, 400);
    for (let i = 0; i < 5; i += 1) {
      const ok = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
      assert.equal(ok.statusCode, 200);
    }
    const limited = await app.inject({ method: 'POST', url: '/api/public/ai-report/generate', headers: headers(token), payload: { activityId: 'act-11' } });
    assert.equal(limited.statusCode, 429);
  });
});

test('默认 Mock Provider 仍可用且输出通过质量闸门', async () => {
  const result = await mockAiProvider.generate(providerInput, 1000);
  const note = validateGrowthNote(result.growthNote);
  assert.equal(note.includes(providerInput.activityName), true);
  assert.equal(note.includes(providerInput.observation), false);
});

test('百炼兼容 Provider 使用服务端配置并按 OpenAI Chat 协议调用', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const note = '这次一起轻松玩一会儿，跟着当下的节奏来，想停就停。';
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ choices: [{ message: { content: note } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
      apiKey: 'test-only-key-not-real',
      model: 'deepseek-v4.1-flash',
      enableThinking: false,
    });
    const result = await provider.generate(providerInput, 1000);
    assert.equal(validateGrowthNote(result.growthNote), note);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal((calls[0]!.init.headers as Record<string, string>).Authorization, 'Bearer test-only-key-not-real');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    assert.equal(body.model, 'deepseek-v4.1-flash');
    assert.equal(body.stream, false);
    assert.equal(body.enable_thinking, false);
    assert.ok(Array.isArray(body.messages));
    assert.equal(JSON.stringify(body).includes(providerInput.observation), true);
  });
});

test('主模型 deepseek-v4.1-flash-1017 请求体不包含未官方确认的 enable_thinking', async () => {
  const bodies: Record<string, unknown>[] = [];
  const note = '这次一起轻松玩一会儿，跟着当下的节奏来，想停就停。';
  await withFetch(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ choices: [{ message: { content: note } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-only-key-not-real',
      model: 'deepseek-v4.1-flash-1017',
    });
    const result = await provider.generate(providerInput, 1000);
    assert.equal(validateGrowthNote(result.growthNote), note);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]!.model, 'deepseek-v4.1-flash-1017');
    assert.equal(Object.prototype.hasOwnProperty.call(bodies[0]!, 'enable_thinking'), false);
  });
});

test('百炼 Provider 严格识别 AllocationQuota.FreeTierOnly，立即停止且不切换模型', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 'AllocationQuota.FreeTierOnly', message: 'free quota exhausted' }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-only-key-not-real',
      model: 'deepseek-v4.1-flash-1017',
    });
    await assert.rejects(
      () => provider.generate(providerInput, 1000),
      (error: unknown) => error instanceof AiQuotaExhaustedError && error.code === 'AI_REPORT_QUOTA_EXHAUSTED',
    );
    assert.equal(calls, 1, '额度耗尽后不得再次调用或切换模型');
  });
});

test('402 付费错误不得冒充免费额度耗尽，按普通不可用回退 P1', async () => {
  await withFetch(async () => new Response(JSON.stringify({ error: { code: 'payment_required' } }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-only-key-not-real',
      model: 'deepseek-v4.1-flash-1017',
    });
    await assert.rejects(
      () => provider.generate(providerInput, 1000),
      (error: unknown) => (error as { code?: string }).code === 'AI_REPORT_UNAVAILABLE',
    );
  });
});

test('泛化的额度或余额不足描述不触发免费额度耗尽识别', async () => {
  await withFetch(async () => new Response(JSON.stringify({ code: 'InsufficientBalance', message: '余额不足' }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  }), async () => {
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-only-key-not-real',
      model: 'deepseek-v4.1-flash-1017',
    });
    await assert.rejects(
      () => provider.generate(providerInput, 1000),
      (error: unknown) => (error as { code?: string }).code === 'AI_REPORT_UNAVAILABLE',
    );
  });
});

test('服务端额度错误返回专用码，客户端可据此回退 P1 本地文案', async () => {
  let calls = 0;
  await withApp({
    async generate() {
      calls += 1;
      throw new AiQuotaExhaustedError();
    },
  }, async (app, token) => {
    await grant(app, token);
    const res = await app.inject({
      method: 'POST',
      url: '/api/public/ai-report/generate',
      headers: headers(token),
      payload: { activityId: 'act-11', observation: '不应继续发送' },
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, 'AI_REPORT_QUOTA_EXHAUSTED');
    assert.equal(calls, 1);
  });
});
