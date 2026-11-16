-- 玩伴日历 T1：新增主题、购买订单、用户权益三个数据模型
-- 生成方式说明：本机未安装 MySQL 且本地 Prisma CLI 异常（详见 T1 验收报告），
-- 故该 SQL 按 prisma/schema.prisma 手工对齐编写，风格与 20261108103000_init 完全一致。
-- 数据库就绪后建议执行 `prisma migrate diff` 重新生成并比对应完全等价，再执行 `prisma migrate deploy`。
-- 本迁移为纯增量：不修改、不删除任何既有表；原有六个模型与数据不受影响。

-- CreateTable: themes（主题；兼容小程序本地主题 ID，不重编）
CREATE TABLE `themes` (
    `id` VARCHAR(64) NOT NULL,
    `title` VARCHAR(120) NOT NULL,
    `subtitle` VARCHAR(255) NULL,
    `description` TEXT NOT NULL,
    `target_goal` VARCHAR(255) NULL,
    `age_range` VARCHAR(32) NOT NULL,
    `cover_image` VARCHAR(255) NULL,
    `is_paid` BOOLEAN NOT NULL DEFAULT false,
    `price` DECIMAL(10,2) NULL,
    `status` ENUM('published', 'offline') NOT NULL DEFAULT 'published',
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `themes_status_idx`(`status`),
    INDEX `themes_is_paid_idx`(`is_paid`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: theme_activities（主题-活动关联，与本地 THEME_RELATIONS 一一对应）
CREATE TABLE `theme_activities` (
    `theme_id` VARCHAR(64) NOT NULL,
    `activity_id` VARCHAR(16) NOT NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `role_tag` VARCHAR(64) NULL,

    INDEX `theme_activities_activity_id_idx`(`activity_id`),
    PRIMARY KEY (`theme_id`, `activity_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: purchases（购买订单；paid 状态仅可由真实支付回调写入，禁止伪造）
CREATE TABLE `purchases` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `order_no` VARCHAR(64) NOT NULL,
    `type` ENUM('membership', 'theme') NOT NULL,
    `theme_id` VARCHAR(64) NULL,
    `amount` DECIMAL(10,2) NOT NULL,
    `status` ENUM('created', 'paid', 'refunded', 'closed') NOT NULL DEFAULT 'created',
    `pay_channel` VARCHAR(32) NULL,
    `transaction_id` VARCHAR(64) NULL,
    `paid_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `purchases_order_no_key`(`order_no`),
    INDEX `purchases_user_id_status_idx`(`user_id`, `status`),
    INDEX `purchases_theme_id_idx`(`theme_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: user_entitlements（用户权益；有效会员解锁全部付费主题，单主题权益不受会员到期影响）
CREATE TABLE `user_entitlements` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `type` ENUM('membership', 'theme') NOT NULL,
    `theme_id` VARCHAR(64) NULL,
    `source` ENUM('purchase', 'admin') NOT NULL,
    `status` ENUM('active', 'revoked') NOT NULL DEFAULT 'active',
    `starts_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expires_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `user_entitlements_user_id_status_idx`(`user_id`, `status`),
    INDEX `user_entitlements_theme_id_idx`(`theme_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `theme_activities` ADD CONSTRAINT `theme_activities_theme_id_fkey` FOREIGN KEY (`theme_id`) REFERENCES `themes`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `theme_activities` ADD CONSTRAINT `theme_activities_activity_id_fkey` FOREIGN KEY (`activity_id`) REFERENCES `activities`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `purchases` ADD CONSTRAINT `purchases_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `purchases` ADD CONSTRAINT `purchases_theme_id_fkey` FOREIGN KEY (`theme_id`) REFERENCES `themes`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE `user_entitlements` ADD CONSTRAINT `user_entitlements_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `user_entitlements` ADD CONSTRAINT `user_entitlements_theme_id_fkey` FOREIGN KEY (`theme_id`) REFERENCES `themes`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
