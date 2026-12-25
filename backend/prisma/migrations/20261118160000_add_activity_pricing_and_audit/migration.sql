-- 玩伴日历：活动收费配置（activities.pricing_*）+ 后台操作审计日志（admin_audit_logs）
-- 生成方式：按 prisma/schema.prisma 手工对齐编写，风格与 20261113160000 一致。
-- 纯增量：给 activities 增加 3 个可空字段 + 1 个索引；新建 admin_audit_logs 一张表。
-- 既有 12 条已审核活动的 pricing_type 保持 NULL（待配置），由运营在后台逐条配置；
-- 代码层对 NULL 一律按「会员专享」安全兜底，不存在「字段为空即免费」的默认。
-- 禁止在生产环境直接执行：部署时使用 `prisma migrate deploy`。

-- AlterTable: activities 收费配置（与安全审核状态 review_status 相互独立）
ALTER TABLE `activities`
    ADD COLUMN `pricing_type` ENUM('free', 'vip', 'theme') NULL,
    ADD COLUMN `pricing_theme_id` VARCHAR(64) NULL,
    ADD COLUMN `pricing_updated_at` DATETIME(3) NULL;

-- CreateIndex: 后台按收费类型筛选
CREATE INDEX `activities_pricing_type_idx` ON `activities`(`pricing_type`);

-- CreateTable: admin_audit_logs（收费配置等敏感变更的操作人 / 时间 / 前后值）
-- 不对管理员与活动建外键：审计记录必须独立留存，目标被删除后仍可追溯。
CREATE TABLE `admin_audit_logs` (
    `id` VARCHAR(191) NOT NULL,
    `admin_id` VARCHAR(64) NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `target_type` VARCHAR(32) NOT NULL,
    `target_id` VARCHAR(64) NOT NULL,
    `before_value` JSON NULL,
    `after_value` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `admin_audit_logs_target_type_target_id_idx`(`target_type`, `target_id`),
    INDEX `admin_audit_logs_admin_id_created_at_idx`(`admin_id`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
