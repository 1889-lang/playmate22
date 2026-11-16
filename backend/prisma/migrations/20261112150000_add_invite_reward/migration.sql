-- 玩伴日历：邀请好友奖励功能（InviteRecord + VipGrantLog + EntitlementSource.invite）
-- 生成方式：按 prisma/schema.prisma 手工对齐编写，风格与 20261108103000_init / 20261110140000 完全一致。
-- 本迁移为纯增量：不修改、不删除任何既有表与字段的数据；52 条活动与原有用户数据不受影响。
-- 禁止在生产环境直接执行：部署时使用 `prisma migrate deploy`。

-- AlterEnum: user_entitlements.source 追加 'invite'（MySQL ENUM 追加值，不影响既有行）
ALTER TABLE `user_entitlements` MODIFY `source` ENUM('purchase', 'admin', 'invite') NOT NULL;

-- AlterTable: users 追加专属邀请码（惰性生成，随机码不含有用户 ID）
ALTER TABLE `users` ADD COLUMN `invite_code` VARCHAR(16) NULL;
CREATE UNIQUE INDEX `users_invite_code_key` ON `users`(`invite_code`);

-- CreateTable: invite_records（邀请关系；invitee_id 全局唯一：一个新人只能绑定一个邀请人）
CREATE TABLE `invite_records` (
    `id` VARCHAR(191) NOT NULL,
    `inviter_id` VARCHAR(191) NOT NULL,
    `invitee_id` VARCHAR(191) NOT NULL,
    `invite_code` VARCHAR(16) NOT NULL,
    `bound_at` DATETIME(3) NOT NULL,
    `deadline_at` DATETIME(3) NOT NULL,
    `valid_days_count` INTEGER NOT NULL DEFAULT 0,
    `status` ENUM('pending', 'completed', 'expired') NOT NULL DEFAULT 'pending',
    `rewarded_at` DATETIME(3) NULL,
    `inviter_rewarded` BOOLEAN NOT NULL DEFAULT false,
    `inviter_skip_reason` VARCHAR(32) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `invite_records_invitee_id_key`(`invitee_id`),
    INDEX `invite_records_inviter_id_status_idx`(`inviter_id`, `status`),
    INDEX `invite_records_status_deadline_at_idx`(`status`, `deadline_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- ForeignKey: invite_records → users
ALTER TABLE `invite_records` ADD CONSTRAINT `invite_records_inviter_id_fkey` FOREIGN KEY (`inviter_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `invite_records` ADD CONSTRAINT `invite_records_invitee_id_fkey` FOREIGN KEY (`invitee_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: vip_grant_logs（会员发放流水；同一业务记录对同一用户只能发放一次）
CREATE TABLE `vip_grant_logs` (
    `id` VARCHAR(191) NOT NULL,
    `user_id` VARCHAR(191) NOT NULL,
    `source` ENUM('payment', 'redeem', 'invite') NOT NULL,
    `related_record_id` VARCHAR(64) NOT NULL,
    `role` VARCHAR(16) NULL,
    `days` INTEGER NOT NULL,
    `before_expire_at` DATETIME(3) NULL,
    `after_expire_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `vip_grant_logs_related_record_id_user_id_key`(`related_record_id`, `user_id`),
    INDEX `vip_grant_logs_user_id_source_created_at_idx`(`user_id`, `source`, `created_at`),
    INDEX `vip_grant_logs_user_id_source_role_created_at_idx`(`user_id`, `source`, `role`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- ForeignKey: vip_grant_logs → users
ALTER TABLE `vip_grant_logs` ADD CONSTRAINT `vip_grant_logs_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
