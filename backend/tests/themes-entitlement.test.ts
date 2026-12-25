import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import { __setPrismaForTest } from '../src/lib/prisma.js';
import {
  EMPTY_ENTITLEMENTS,
  evaluateEntitlements,
  isEntitlementEffective,
  isThemeUnlocked,
  type EntitlementLike,
  type EffectiveEntitlements,
} from '../src/lib/entitlement.js';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'test-secret-please-change-me-32-chars';

/* ---------------- 测试数据基座 ---------------- */

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const past = (days: number) => new Date(NOW - days * DAY);
const future = (days: number) => new Date(NOW + days * DAY);

const T_FREE = { id: 'theme-free', isPaid: false, status: 'published' };
const T_A = { id: 'theme-a', isPaid: true, status: 'published' };
const T_B = { id: 'theme-b', isPaid: true, status: 'published' };
const T_OFF = { id: 'theme-off', isPaid: true, status: 'offline' };

const ACT_FREE = { id: 'act-free', reviewStatus: 'approved', title: '免费活动', pricingType: 'free' };
// 新规则：付费主题活动必须单独购买主题，会员不自动解锁
const ACT_PAID = { id: 'act-paid', reviewStatus: 'approved', title: '付费活动', pricingType: 'theme', pricingThemeId: 'theme-a' };
const ACT_PENDING = { id: 'act-pending', reviewStatus: 'pending_safety_audit', title: '待审活动', pricingType: 'vip' };

/** 活动完整内容里受保护字样的判定依据 */
const PROTECTED_FIELDS = ['steps', 'materials', 'parentPrompt', 'observationTips', 'alternativePlay', 'safetyReminder', 'stopCondition', 'prerequisite', 'source'];

interface EntitlementRow extends EntitlementLike {}
const member = (over: Partial<EntitlementRow> = {}): EntitlementRow => ({
  type: 'membership', themeId: null, status: 'active', startsAt: past(1), expiresAt: future(30), ...over,
});
const themeEnt = (themeId: string, over: Partial<EntitlementRow> = {}): EntitlementRow => ({
  type: 'theme', themeId, status: 'active', startsAt: past(1), expiresAt: null, ...over,
});

/** 关联行：主题详情用 activity 形态，活动详情用 theme 形态，由 fake 按调用方原样返回 */
interface LinkRow {
  themeId: string;
  activityId: string;
  sortOrder: number;
  roleTag?: string | null;
  activity?: Record<string, unknown> | null;
  theme?: Record<string, unknown> | null;
}

/** 按select白名单投影，模拟 Prisma 的字段过滤（验证路由 select 白名单的真实效果） */
function project(
  row: Record<string, unknown> | null,
  select: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!row) return null;
  if (!select || typeof select !== 'object') return row;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (key in row) out[key] = row[key];
  }
  return out;
}

/**
 * 查询日志：记录每次 activity.findUnique 的 select，
 * 用于断言「未解锁用户不得触发完整内容查询」这一安全约束。
 */
const activityFindUniqueCalls: Array<{ id: string; select?: Record<string, unknown> }> = [];

function resetActivityQueryLog(): void {
  activityFindUniqueCalls.length = 0;
}

/** 完整内容查询 = select 中显式包含受保护字段（steps）的那一次 */
function fullContentQueryCount(): number {
  return activityFindUniqueCalls.filter((call) => call.select && 'steps' in call.select).length;
}

function fakePrisma(opts: {
  entitlements?: EntitlementRow[];
  themes?: Array<{ id: string; isPaid: boolean; status: string }>;
  links?: LinkRow[];
  activityById?: Record<string, Record<string, unknown> | null>;
  /** 列表接口用的活动行（仅形状模拟，供兼容性用例断言响应结构） */
  activityList?: Array<Record<string, unknown> & { reviewStatus?: string }>;
}): PrismaClient {
  const themes = opts.themes ?? [];
  const links = opts.links ?? [];
  return {
    userEntitlement: {
      findMany: async () => opts.entitlements ?? [],
    },
    theme: {
      findMany: async (args: { select?: Record<string, unknown> }) =>
        themes.filter((t) => t.status === 'published').map((t) => project(t, args.select)),
      findUnique: async (args: { where: { id: string }; select?: Record<string, unknown> }) =>
        project(themes.find((t) => t.id === args.where.id) ?? null, args.select),
    },
    themeActivity: {
      findMany: async (args: {
        where: { themeId?: string; activityId?: string; activity?: { is?: { reviewStatus?: string } } };
        select?: { sortOrder?: unknown; roleTag?: unknown; activity?: { select?: Record<string, unknown> } };
      }) =>
        links
          .filter(
            (l) =>
              (!args.where.themeId || l.themeId === args.where.themeId) &&
              (!args.where.activityId || l.activityId === args.where.activityId),
          )
          // 模拟 Prisma 对 to-one 关联的 is 过滤（主题详情只取 approved 活动）
          .filter((l) => {
            const expected = args.where.activity?.is?.reviewStatus;
            if (expected === undefined) return true;
            if (!l.activity) return false;
            return (l.activity as { reviewStatus?: string }).reviewStatus === expected;
          })
          .map((l) => {
            if (!args.select) return l;
            const out: Record<string, unknown> = {};
            for (const key of Object.keys(args.select)) {
              if (key === 'activity') {
                out.activity = project(l.activity ?? null, args.select.activity?.select);
              } else if (key in l) {
                out[key] = l[key as keyof LinkRow];
              }
            }
            return out;
          }),
    },
    activity: {
      findUnique: async (args: { where: { id: string }; select?: Record<string, unknown> }) => {
        activityFindUniqueCalls.push({ id: args.where.id, select: args.select });
        const table = opts.activityById ?? {};
        return project(table[args.where.id] ?? null, args.select);
      },
      // 兼容性用例 31 需要：列表接口的取数方法（fake 只做形状模拟，不实现真实筛选）
      findMany: async (args: { select?: Record<string, unknown> }) => {
        const rows = (opts.activityList ?? []).filter((r) => r.reviewStatus === 'approved');
        return rows.map((row) => project(row, args.select));
      },
      count: async () => (opts.activityList ?? []).filter((r) => r.reviewStatus === 'approved').length,
    },
  } as unknown as PrismaClient;
}

function userToken(app: FastifyInstance, sub = 'user-1'): string {
  return app.jwt.sign({ sub, typ: 'user' });
}
function adminToken(app: FastifyInstance): string {
  return app.jwt.sign({ sub: 'admin-1', username: 'admin', role: 'admin', typ: 'admin' });
}
function auth(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function withApp(fn: (app: FastifyInstance) => Promise<void>): Promise<void> {
  const app = await buildApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    __setPrismaForTest(null);
  }
}

/* ============ 一、纯权益判断（用例 1–10） ============ */

test('1. 无权益用户：无会员、无单主题解锁', () => {
  const eff = evaluateEntitlements([], new Date(NOW));
  assert.equal(eff.hasMembership, false);
  assert.equal(eff.unlockedThemeIds.size, 0);
  assert.equal(isThemeUnlocked(T_A, eff), false);
});

test('2. 有效会员解锁全部已发布付费主题，但不影响 offline', () => {
  const eff = evaluateEntitlements([member()], new Date(NOW));
  assert.equal(eff.hasMembership, true);
  assert.equal(isThemeUnlocked(T_A, eff), true);
  assert.equal(isThemeUnlocked(T_B, eff), true);
  assert.equal(isThemeUnlocked(T_OFF, eff), false);
});

test('3. 会员未到 startsAt 时不生效', () => {
  const eff = evaluateEntitlements([member({ startsAt: future(1) })], new Date(NOW));
  assert.equal(eff.hasMembership, false);
  assert.equal(isThemeUnlocked(T_A, eff), false);
});

test('4. 会员已过期不生效', () => {
  const eff = evaluateEntitlements([member({ expiresAt: past(1) })], new Date(NOW));
  assert.equal(eff.hasMembership, false);
});

test('5. 单主题永久权益（expiresAt=null）生效', () => {
  const eff = evaluateEntitlements([themeEnt('theme-a')], new Date(NOW));
  assert.equal(eff.unlockedThemeIds.has('theme-a'), true);
  assert.equal(isThemeUnlocked(T_A, eff), true);
  assert.equal(isThemeUnlocked(T_B, eff), false);
});

test('6. 单主题权益已过期不生效', () => {
  const eff = evaluateEntitlements([themeEnt('theme-a', { expiresAt: past(1) })], new Date(NOW));
  assert.equal(eff.unlockedThemeIds.has('theme-a'), false);
  assert.equal(isThemeUnlocked(T_A, eff), false);
});

test('7. 单主题 revoked 不生效', () => {
  const eff = evaluateEntitlements([themeEnt('theme-a', { status: 'revoked' })], new Date(NOW));
  assert.equal(isThemeUnlocked(T_A, eff), false);
});

test('8. 过期会员 + 单主题永久权益：只有单主题解锁', () => {
  const eff = evaluateEntitlements([member({ expiresAt: past(1) }), themeEnt('theme-a')], new Date(NOW));
  assert.equal(eff.hasMembership, false);
  assert.equal(isThemeUnlocked(T_A, eff), true);
  assert.equal(isThemeUnlocked(T_B, eff), false);
});

test('9. 有效会员 + 单主题权益：权益取并集', () => {
  const eff = evaluateEntitlements([member(), themeEnt('theme-a')], new Date(NOW));
  assert.equal(eff.hasMembership, true);
  assert.equal(isThemeUnlocked(T_A, eff), true);
  assert.equal(isThemeUnlocked(T_B, eff), true);
});

test('10. 免费主题始终解锁（含游客空权益）', () => {
  assert.equal(isThemeUnlocked(T_FREE, EMPTY_ENTITLEMENTS), true);
  assert.equal(isEntitlementEffective(member(), new Date(NOW)), true);
});

/* ============ 二、主题接口（用例 11–18） ============ */

const LIST_THEMES = [T_FREE, T_A, T_B, T_OFF];

test('11. 游客主题列表：免费解锁、付费锁定、offline 不出现', async () => {
  __setPrismaForTest(fakePrisma({ themes: LIST_THEMES }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { items: Array<{ id: string; unlocked: boolean; isPaid: boolean }> };
    assert.equal(body.items.length, 3, 'offline 主题不得出现');
    assert.equal(JSON.stringify(body).includes('theme-off'), false);
    const map = new Map(body.items.map((t) => [t.id, t.unlocked]));
    assert.equal(map.get('theme-free'), true);
    assert.equal(map.get('theme-a'), false);
    assert.equal(map.get('theme-b'), false);
    // 游客响应不含任何权益内部字段
    assert.equal(JSON.stringify(body).includes('entitlement'), false);
    assert.equal(JSON.stringify(body).includes('membership'), false);
  });
});

test('12. 登录用户主题列表：有效会员全部付费主题解锁', async () => {
  __setPrismaForTest(fakePrisma({ themes: LIST_THEMES, entitlements: [member()] }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { items: Array<{ id: string; unlocked: boolean }> };
    const map = new Map(body.items.map((t) => [t.id, t.unlocked]));
    assert.equal(map.get('theme-a'), true);
    assert.equal(map.get('theme-b'), true);
    assert.equal(map.get('theme-free'), true);
  });
});

test('13. 主题详情包含活动预览（roleTag/sortOrder/locked）', async () => {
  __setPrismaForTest(fakePrisma({
    themes: [T_FREE],
    links: [{
      themeId: 'theme-free', activityId: 'act-free', sortOrder: 1, roleTag: '预览',
      activity: { id: 'act-free', title: '免费活动', subtitle: null, ageRange: '6-8个月', category: '感官', duration: '10分钟', coverImage: null, accentColor: null, reviewStatus: 'approved' },
    }],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes/theme-free' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { theme: { id: string; unlocked: boolean }; activities: Array<Record<string, unknown>> };
    assert.equal(body.theme.unlocked, true);
    assert.equal(body.activities.length, 1);
    assert.equal(body.activities[0]?.roleTag, '预览');
    assert.equal(body.activities[0]?.sortOrder, 1);
    assert.equal(body.activities[0]?.locked, false);
    assert.equal(body.activities[0]?.title, '免费活动');
  });
});

test('14. 未发布（offline）与不存在主题统一 404', async () => {
  __setPrismaForTest(fakePrisma({ themes: [T_OFF] }));
  await withApp(async (app) => {
    for (const id of ['theme-off', 'theme-not-exist']) {
      const res = await app.inject({ method: 'GET', url: `/api/public/themes/${id}` });
      assert.equal(res.statusCode, 404, id);
    }
  });
});

test('15. pending_safety_audit 活动不展示在主题详情', async () => {
  __setPrismaForTest(fakePrisma({
    themes: [T_A],
    links: [
      { themeId: 'theme-a', activityId: 'act-paid', sortOrder: 1, activity: { id: 'act-paid', title: '付费活动', reviewStatus: 'approved' } },
      { themeId: 'theme-a', activityId: 'act-pending', sortOrder: 2, activity: { id: 'act-pending', title: '待审活动', reviewStatus: 'pending_safety_audit' } },
    ],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes/theme-a' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { activities: Array<{ id?: string }> };
    assert.equal(JSON.stringify(body).includes('act-pending'), false, '待审活动不得出现');
    assert.equal(JSON.stringify(body).includes('act-paid'), true);
  });
});

test('16. 未解锁主题的活动预览不含完整内容字段', async () => {
  __setPrismaForTest(fakePrisma({
    themes: [T_A],
    links: [{
      themeId: 'theme-a', activityId: 'act-paid', sortOrder: 1,
      activity: { id: 'act-paid', title: '付费活动', reviewStatus: 'approved', steps: [{ stepNumber: 1 }], materials: ['x'] },
    }],
    entitlements: [],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes/theme-a' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { activities: Array<{ locked?: boolean }> };
    assert.equal(body.activities[0]?.locked, true);
    assert.equal(res.body.includes('"steps"'), false, '预览不得包含 steps');
    assert.equal(res.body.includes('"materials"'), false, '预览不得包含 materials');
  });
});

test('17. 管理员令牌访问主题接口 403', async () => {
  __setPrismaForTest(fakePrisma({ themes: LIST_THEMES }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes', headers: auth(adminToken(app)) });
    assert.equal(res.statusCode, 403);
    const res2 = await app.inject({ method: 'GET', url: '/api/public/themes/theme-a', headers: auth(adminToken(app)) });
    assert.equal(res2.statusCode, 403);
  });
});

test('18. 无效令牌访问主题接口 401（不静默降级为游客）', async () => {
  __setPrismaForTest(fakePrisma({ themes: LIST_THEMES }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/themes', headers: auth('broken-token') });
    assert.equal(res.statusCode, 401);
  });
});

/* ============ 三、完整活动接口（用例 19–30） ============ */

const FULL_PAID_ACTIVITY = {
  id: 'act-paid', reviewStatus: 'approved', title: '付费活动', steps: [{ stepNumber: 1, title: 's' }],
  materials: ['积木'], auditReason: null, isVip: true,
  // 新规则：收费类型明确为付费主题（主题未配置/已下架时由路由兜底 404）
  pricingType: 'theme', pricingThemeId: 'theme-a',
};

function paidActivityFixture(): Parameters<typeof fakePrisma>[0] {
  return {
    themes: [T_A, T_OFF],
    links: [{ themeId: 'theme-a', activityId: 'act-paid', sortOrder: 1, theme: { id: 'theme-a', isPaid: true, status: 'published' } }],
    activityById: { 'act-paid': FULL_PAID_ACTIVITY, 'act-free': ACT_FREE, 'act-pending': ACT_PENDING },
  };
}

test('19. 游客访问免费（无关联主题）活动详情成功', async () => {
  __setPrismaForTest(fakePrisma({ activityById: { 'act-free': ACT_FREE } }));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-free' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { activity: { id: string } };
    assert.equal(body.activity.id, 'act-free');
    // 免费活动：权限判断直接放行，完整内容查询恰好发生一次
    assert.equal(fullContentQueryCount(), 1, '免费活动应执行一次完整内容查询');
  });
});

test('20. 登录用户访问免费活动详情成功', async () => {
  __setPrismaForTest(fakePrisma({ activityById: { 'act-free': ACT_FREE } }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-free', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 200);
  });
});

test('21. 未登录访问付费主题活动详情 403 THEME_PURCHASE_REQUIRED', async () => {
  __setPrismaForTest(fakePrisma(paidActivityFixture()));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid' });
    assert.equal(res.statusCode, 403);
    const body = res.json() as { code: string };
    assert.equal(body.code, 'THEME_PURCHASE_REQUIRED');
    assert.equal(res.body.includes('steps'), false);
    assert.equal(res.body.includes('materials'), false);
    // 安全约束：未解锁时完整内容查询必须一次都没有发生
    assert.equal(fullContentQueryCount(), 0, '未登录访问付费活动不得触发完整内容查询');
  });
});

test('22. 已登录但无权益访问付费活动详情 403', async () => {
  __setPrismaForTest(fakePrisma({ ...paidActivityFixture(), entitlements: [] }));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 403);
    assert.equal((res.json() as { code: string }).code, 'THEME_PURCHASE_REQUIRED');
    assert.equal(fullContentQueryCount(), 0, '无权益用户不得触发完整内容查询');
  });
});

test('23. 有效会员访问付费主题活动仍被拒绝（会员不自动解锁主题）', async () => {
  __setPrismaForTest(fakePrisma({ ...paidActivityFixture(), entitlements: [member()] }));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 403, '会员身份不能替代主题购买');
    assert.equal((res.json() as { code: string }).code, 'THEME_PURCHASE_REQUIRED');
    assert.equal(fullContentQueryCount(), 0, '会员未购主题不得触发完整内容查询');
  });
});

test('24. 单主题永久权益访问对应活动成功', async () => {
  __setPrismaForTest(fakePrisma({ ...paidActivityFixture(), entitlements: [themeEnt('theme-a')] }));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 200);
    assert.equal(fullContentQueryCount(), 1, '单主题权益放行后完整内容查询恰好一次');
  });
});

test('25. 会员过期但拥有永久单主题权益仍可访问', async () => {
  __setPrismaForTest(fakePrisma({
    ...paidActivityFixture(),
    entitlements: [member({ expiresAt: past(1) }), themeEnt('theme-a')],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 200);
  });
});

test('26. revoked 权益无法访问付费活动', async () => {
  __setPrismaForTest(fakePrisma({
    ...paidActivityFixture(),
    entitlements: [themeEnt('theme-a', { status: 'revoked' })],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 403);
  });
});

test('27. 未审核活动返回 404，不泄露内容', async () => {
  __setPrismaForTest(fakePrisma({ activityById: { 'act-pending': ACT_PENDING } }));
  resetActivityQueryLog();
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-pending' });
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.includes('待审活动'), false);
    // 未审核活动在最小校验阶段即 404，绝不应触发完整内容查询
    assert.equal(fullContentQueryCount(), 0, '未审核活动不得触发完整内容查询');
  });
});

test('28. 不存在的活动返回 404', async () => {
  __setPrismaForTest(fakePrisma({}));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-not-exist' });
    assert.equal(res.statusCode, 404);
  });
});

test('29. 管理员令牌访问活动详情 403', async () => {
  __setPrismaForTest(fakePrisma({ activityById: { 'act-free': ACT_FREE } }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-free', headers: auth(adminToken(app)) });
    assert.equal(res.statusCode, 403);
  });
});

test('30. 付费未解锁响应不含 steps/materials 等完整字段', async () => {
  __setPrismaForTest(fakePrisma({ ...paidActivityFixture(), entitlements: [themeEnt('theme-b')] }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 403);
    for (const field of PROTECTED_FIELDS) {
      assert.equal(res.body.includes(`"${field}"`), false, `403 响应不得包含 ${field}`);
    }
  });
});

/* ============ 四、兼容性与补充 ============ */

test('31. 现有活动列表接口行为不变（分页结构与字段白名单）', async () => {
  __setPrismaForTest(fakePrisma({
    activityList: [
      {
        id: 'act-free',
        title: '免费活动',
        subtitle: null,
        ageRange: '6-8个月',
        category: '感官',
        duration: '10分钟',
        coverImage: null,
        accentColor: null,
        reviewStatus: 'approved',
      },
    ],
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities?page=1&pageSize=5' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { items: unknown[]; total: number; page: number; pageSize: number };
    assert.deepEqual(Object.keys(body).sort(), ['items', 'page', 'pageSize', 'total']);
    // 列表仍走既有字段白名单：不得因为新增详情接口而扩大列表返回字段
    for (const field of PROTECTED_FIELDS) {
      assert.equal(res.body.includes(`"${field}"`), false, `列表响应不得包含 ${field}`);
    }
  });
});

test('32. 只关联 offline 主题的活动不可通过公开接口访问（404）', async () => {
  __setPrismaForTest(fakePrisma({
    themes: [T_OFF],
    links: [{ themeId: 'theme-off', activityId: 'act-paid', sortOrder: 1, theme: { id: 'theme-off', isPaid: true, status: 'offline' } }],
    activityById: { 'act-paid': FULL_PAID_ACTIVITY },
  }));
  await withApp(async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid', headers: auth(userToken(app)) });
    assert.equal(res.statusCode, 404);
  });
});

test('33. 收费类型是唯一参与依据：关联免费主题不再放行付费主题活动', async () => {
  __setPrismaForTest(fakePrisma({
    themes: [T_FREE, T_A],
    links: [
      { themeId: 'theme-free', activityId: 'act-paid', sortOrder: 1, theme: { id: 'theme-free', isPaid: false, status: 'published' } },
      { themeId: 'theme-a', activityId: 'act-paid', sortOrder: 2, theme: { id: 'theme-a', isPaid: true, status: 'published' } },
    ],
    activityById: { 'act-paid': FULL_PAID_ACTIVITY },
  }));
  await withApp(async (app) => {
    // 游客：pricingType=theme → 403（旧逻辑会因关联了免费主题而放行，已废弃）
    const guest = await app.inject({ method: 'GET', url: '/api/public/activities/act-paid' });
    assert.equal(guest.statusCode, 403);
    assert.equal((guest.json() as { code: string }).code, 'THEME_PURCHASE_REQUIRED');
  });
});
