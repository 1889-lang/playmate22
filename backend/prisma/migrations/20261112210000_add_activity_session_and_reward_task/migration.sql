-- 玩伴日历：P1 活动参与凭证（activity_sessions）+ P6 邀请发奖补偿任务（invite_reward_tasks）
-- 生成方式：按 prisma/schema.prisma 手工对齐编写，风格与 20261108103000_init / 20261112150000 一致。
-- 纯增量：不修改、不删除任何既有表与字段；不触碰原有用户、活动、打卡、权益数据。
-- 禁止在生产环境直接执行：部署时使用 `prisma migrate deploy`。

-- CreateTable: activity_sessions（服务端签发的活动参与凭证，用于判定「有效游戏使用」）
CREATE TABLE `activity_sessions` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `activity_id` VARCHAR(16) NOT NULL,
    `started_at` DATETIME(3) NOT NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `min_seconds` INTEGER NOT NULL,
    `consumed_at` DATETIME(3) NULL,
    `verified` BOOLEAN NOT NULL DEFAULT false,
    `elapsed_seconds` INTEGER NULL,
    `record_id` VARCHAR(191) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `activity_sessions_record_id_key`(`record_id`),
    INDEX `activity_sessions_user_id_activity_id_consumed_at_idx`(`user_id`, `activity_id`, `consumed_at`),
    INDEX `activity_sessions_user_id_verified_started_at_idx`(`user_id`, `verified`, `started_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- ForeignKey: activity_sessions → users / activities
ALTER TABLE `activity_sessions` ADD CONSTRAINT `activity_sessions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `activity_sessions` ADD CONSTRAINT `activity_sessions_activity_id_fkey` FOREIGN KEY (`activity_id`) REFERENCES `activities`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: invite_reward_tasks（一条邀请记录一个发奖任务，失败可追踪、可按退避重试）
CREATE TABLE `invite_reward_tasks` (
    `id` VARCHAR(191) NOT NULL,
    `invite_record_id` VARCHAR(191) NOT NULL,
    `inviter_id` VARCHAR(191) NOT NULL,
    `state` ENUM('pending', 'success', 'skipped', 'failed') NOT NULL DEFAULT 'pending',
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `last_error` VARCHAR(255) NULL,
    `next_retry_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `invite_reward_tasks_invite_record_id_key`(`invite_record_id`),
    INDEX `invite_reward_tasks_state_next_retry_at_idx`(`state`, `next_retry_at`),
    INDEX `invite_reward_tasks_inviter_id_state_idx`(`inviter_id`, `state`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- ForeignKey: invite_reward_tasks → invite_records
ALTER TABLE `invite_reward_tasks` ADD CONSTRAINT `invite_reward_tasks_invite_record_id_fkey` FOREIGN KEY (`invite_record_id`) REFERENCES `invite_records`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- 历史数据回填：上线前「任务已完成但奖励未发放且无跳过原因」的记录，补一条待发奖任务。
-- 只补任务不直接发奖：由补偿逻辑走统一发奖入口，保证幂等与月度额度仍然生效。
INSERT INTO `invite_reward_tasks` (`id`, `invite_record_id`, `inviter_id`, `state`, `attempts`, `created_at`, `updated_at`)
SELECT CONCAT('backfill-', `id`), `id`, `inviter_id`, 'pending', 0, NOW(3), NOW(3)
FROM `invite_records`
WHERE `status` = 'completed' AND `inviter_rewarded` = false AND `inviter_skip_reason` IS NULL
ON DUPLICATE KEY UPDATE `invite_reward_tasks`.`updated_at` = `invite_reward_tasks`.`updated_at`;
