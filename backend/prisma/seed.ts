/**
 * 数据库种子脚本（幂等，可重复执行）
 *
 * 职责一：初始化后台管理员（仅当提供 ADMIN_SEED_USERNAME / ADMIN_SEED_PASSWORD 时执行；
 *         未提供时跳过，不再作为硬性要求）。
 * 职责二：将小程序本地 3 个主题及其活动关联入库（T1）。
 *         幂等策略：已存在的主题/关联一律跳过、绝不覆盖，
 *         避免覆盖管理员在后台修改过的主题配置（isPaid/price/status 等）。
 *
 * 安全约束：
 *   - 不创建虚构用户、会员、购买订单；
 *   - 不写入任何 paid 状态的订单；
 *   - 新主题默认 isPaid=false、price 为空（是否付费由运营决策，不擅自标记）。
 *
 * 用法: DATABASE_URL="mysql://..." npm run db:seed
 *       可选: ADMIN_SEED_USERNAME=xxx ADMIN_SEED_PASSWORD=xxxxxx
 */
import { createRequire } from 'node:module';
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const require = createRequire(import.meta.url);
const { THEMES, THEME_RELATIONS } = require('../../miniprogram/data/themes.js');

const BCRYPT_ROUNDS = 12;

async function seedAdmin(prisma: PrismaClient): Promise<void> {
  const username = process.env.ADMIN_SEED_USERNAME;
  const password = process.env.ADMIN_SEED_PASSWORD;
  const displayName = process.env.ADMIN_SEED_DISPLAY_NAME ?? null;

  if (!username || !password) {
    console.log('[seed] 未提供 ADMIN_SEED_USERNAME / ADMIN_SEED_PASSWORD，跳过管理员初始化');
    return;
  }
  if (password.length < 8) {
    console.error('[seed] 管理员密码长度至少 8 位，已跳过管理员初始化');
    return;
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const admin = await prisma.admin.upsert({
    where: { username },
    update: { passwordHash, displayName },
    create: { username, passwordHash, displayName, role: 'super_admin' },
  });
  console.log(`[seed] 管理员已就绪: ${admin.username} (${admin.role})`);
}

async function seedThemes(prisma: PrismaClient): Promise<void> {
  // 幂等且不覆盖：update 为空对象，已存在的主题（含后台修改过的 isPaid/price/status）原样保留
  for (const theme of THEMES as Array<Record<string, unknown>>) {
    await prisma.theme.upsert({
      where: { id: theme.id as string },
      update: {},
      create: {
        id: theme.id as string,
        title: theme.title as string,
        subtitle: (theme.subtitle as string) ?? null,
        description: theme.description as string,
        targetGoal: (theme.targetGoal as string) ?? null,
        ageRange: theme.ageRange as string,
        coverImage: (theme.coverImage as string) ?? null,
        isPaid: false,
        price: null,
        status: 'published',
        sortOrder: (theme.sortOrder as number) ?? 0,
      },
    });
  }
  console.log(`[seed] 主题入库检查完成: 共处理 ${THEMES.length} 个（已存在的不做任何修改）`);

  for (const rel of THEME_RELATIONS as Array<Record<string, unknown>>) {
    await prisma.themeActivity.upsert({
      where: {
        themeId_activityId: {
          themeId: rel.themeId as string,
          activityId: rel.activityId as string,
        },
      },
      update: {},
      create: {
        themeId: rel.themeId as string,
        activityId: rel.activityId as string,
        sortOrder: (rel.sortOrder as number) ?? 0,
        roleTag: (rel.roleTag as string) ?? null,
      },
    });
  }
  console.log(`[seed] 主题-活动关联检查完成: 共处理 ${THEME_RELATIONS.length} 条（已存在的不做任何修改）`);
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.error('[seed] 未配置 DATABASE_URL，数据库应部署在服务器，本地不建库');
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    await seedAdmin(prisma);
    await seedThemes(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('[seed] 执行失败', error);
  process.exit(1);
});
