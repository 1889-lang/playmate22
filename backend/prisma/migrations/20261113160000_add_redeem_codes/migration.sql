-- 玩伴日历：兑换码（redeem_codes）+ user_entitlements.source 追加 'redeem'
-- 生成方式：按 prisma/schema.prisma 手工对齐编写，风格与 20261112210000 一致。
-- 纯增量：新增一张表；对 user_entitlements 仅扩展枚举取值（MODIFY ENUM 追加值不影响既有行）。
-- 禁止在生产环境直接执行：部署时使用 `prisma migrate deploy`。

-- CreateTable: redeem_codes（单次使用的会员时长兑换码；不与用户建外键，兑换留痕便于审计）
CREATE TABLE `redeem_codes` (
    `id` VARCHAR(191) NOT NULL,
    `code` VARCHAR(32) NOT NULL,
    `days` INTEGER NOT NULL,
    `status` ENUM('active', 'used', 'disabled') NOT NULL DEFAULT 'active',
    `note` VARCHAR(128) NULL,
    `batch` VARCHAR(64) NULL,
    `used_by` VARCHAR(191) NULL,
    `used_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `redeem_codes_code_key`(`code`),
    INDEX `redeem_codes_status_created_at_idx`(`status`, `created_at`),
    INDEX `redeem_codes_used_by_idx`(`used_by`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterEnum: user_entitlements.source 追加 'redeem'
-- 兑换码成功后通过 grantVipMembership(source='redeem') 写入会员权益行；
-- 不占用邀请奖励月度额度（role 为空），与 payment 同一顺延逻辑。
ALTER TABLE `user_entitlements` MODIFY `source` ENUM('purchase', 'admin', 'invite', 'payment', 'redeem') NOT NULL;
