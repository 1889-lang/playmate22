-- AI 小报服务端授权。仅新增本地迁移文件，本轮不连接或迁移任何数据库。
CREATE TABLE `user_ai_report_consents` (
  `id` VARCHAR(191) NOT NULL,
  `user_id` VARCHAR(191) NOT NULL,
  `policy_version` VARCHAR(64) NOT NULL,
  `guardian_confirmed` BOOLEAN NOT NULL DEFAULT false,
  `status` VARCHAR(16) NOT NULL DEFAULT 'active',
  `granted_at` DATETIME(3) NULL,
  `revoked_at` DATETIME(3) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_ai_report_consents_user_id_key` (`user_id`),
  KEY `user_ai_report_consents_status_idx` (`status`),
  CONSTRAINT `user_ai_report_consents_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
