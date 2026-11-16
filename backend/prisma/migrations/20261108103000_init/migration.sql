-- 玩伴日历 初始迁移
-- 生成方式说明：本机未安装 MySQL 且不允许本地建库，故该 SQL 按 prisma/schema.prisma 手工对齐编写。
-- 服务器数据库就绪后，建议执行 `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script`
-- 重新生成并与本文件比对（应完全等价），再执行 `npx prisma migrate deploy`。

-- CreateTable: users
CREATE TABLE `users` (
    `id` VARCHAR(191) NOT NULL,
    `open_id` VARCHAR(64) NOT NULL,
    `union_id` VARCHAR(64) NULL,
    `status` ENUM('active', 'disabled') NOT NULL DEFAULT 'active',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_open_id_key`(`open_id`),
    UNIQUE INDEX `users_union_id_key`(`union_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: babies（一用户一宝宝：user_id 唯一）
CREATE TABLE `babies` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `nickname` VARCHAR(32) NULL,
    `birthday` DATE NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `babies_user_id_key`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: activities（沿用小程序原有活动 ID）
CREATE TABLE `activities` (
    `id` VARCHAR(16) NOT NULL,
    `title` VARCHAR(120) NOT NULL,
    `subtitle` VARCHAR(255) NULL,
    `age_range` VARCHAR(32) NOT NULL,
    `category` VARCHAR(32) NOT NULL,
    `duration` VARCHAR(32) NOT NULL,
    `cover_image` VARCHAR(255) NULL,
    `materials` JSON NOT NULL,
    `prerequisite` TEXT NULL,
    `steps` JSON NOT NULL,
    `parent_prompt` TEXT NULL,
    `observation_tips` JSON NULL,
    `alternative_play` TEXT NULL,
    `developmental_domain` VARCHAR(160) NULL,
    `safety_reminder` TEXT NULL,
    `stop_condition` TEXT NULL,
    `source` VARCHAR(200) NULL,
    `is_reviewed` BOOLEAN NOT NULL DEFAULT false,
    `review_status` ENUM('approved', 'pending_safety_audit') NOT NULL DEFAULT 'pending_safety_audit',
    `audit_reason` TEXT NULL,
    `accent_color` ENUM('sage', 'apricot', 'coral', 'blue') NULL,
    `is_vip` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `activities_review_status_idx`(`review_status`),
    INDEX `activities_age_range_idx`(`age_range`),
    INDEX `activities_category_idx`(`category`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: activity_records（activityId 可为空；保留原始标题）
CREATE TABLE `activity_records` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `activity_id` VARCHAR(16) NULL,
    `activity_title` VARCHAR(120) NOT NULL,
    `duration_minutes` INTEGER NULL,
    `total_count` INTEGER NULL,
    `mood` VARCHAR(64) NULL,
    `cover_image` VARCHAR(255) NULL,
    `played_at` DATETIME(3) NOT NULL,
    `legacy_id` VARCHAR(64) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `activity_records_legacy_id_key`(`legacy_id`),
    INDEX `activity_records_user_id_played_at_idx`(`user_id`, `played_at`),
    INDEX `activity_records_activity_id_idx`(`activity_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: feedback
CREATE TABLE `feedback` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NULL,
    `type` ENUM('bug', 'content', 'suggestion', 'other') NOT NULL DEFAULT 'other',
    `content` TEXT NOT NULL,
    `status` ENUM('pending', 'processing', 'resolved', 'closed') NOT NULL DEFAULT 'pending',
    `handled_by_admin_id` VARCHAR(32) NULL,
    `handled_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `feedback_status_idx`(`status`),
    INDEX `feedback_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: admins（仅保存 bcrypt 哈希）
CREATE TABLE `admins` (
    `id` VARCHAR(191) NOT NULL,
    `username` VARCHAR(64) NOT NULL,
    `password_hash` VARCHAR(255) NOT NULL,
    `display_name` VARCHAR(64) NULL,
    `role` ENUM('super_admin', 'admin') NOT NULL DEFAULT 'admin',
    `status` ENUM('active', 'disabled') NOT NULL DEFAULT 'active',
    `last_login_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `admins_username_key`(`username`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `babies` ADD CONSTRAINT `babies_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `activity_records` ADD CONSTRAINT `activity_records_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `activity_records` ADD CONSTRAINT `activity_records_activity_id_fkey` FOREIGN KEY (`activity_id`) REFERENCES `activities`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `feedback` ADD CONSTRAINT `feedback_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
