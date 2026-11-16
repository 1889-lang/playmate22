-- 玩伴日历：第一期会员支付（purchases 扩展 + 权益来源追加 payment）
-- 生成方式：按 prisma/schema.prisma 手工对齐编写，风格与既有迁移完全一致。
-- 纯增量迁移：不修改、不删除既有列与任何行数据；不触碰 52 条活动与用户数据。
-- 部署方式：`npx prisma migrate deploy`（不要使用 migrate dev，也不要在本地连生产库执行）。

-- AlterEnum: user_entitlements.source 追加 'payment'
-- 第一期会员支付写入 source=payment 的权益行；不占用邀请奖励的月度额度（role 为空）。
ALTER TABLE `user_entitlements` MODIFY `source` ENUM('purchase', 'admin', 'invite', 'payment') NOT NULL;

-- AlterTable: purchases 追加会员商品快照与发放状态
-- 全部为可空列或带默认值，历史订单（如有）不受影响。
ALTER TABLE `purchases`
    ADD COLUMN `product_id` VARCHAR(64) NULL,
    ADD COLUMN `product_name` VARCHAR(64) NULL,
    ADD COLUMN `vip_days` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `paid_fee` INTEGER NULL,
    ADD COLUMN `wx_order_id` VARCHAR(64) NULL,
    ADD COLUMN `grant_state` ENUM('none', 'pending', 'success', 'failed') NOT NULL DEFAULT 'none',
    ADD COLUMN `grant_attempts` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `grant_error` VARCHAR(255) NULL,
    ADD COLUMN `grant_next_retry_at` DATETIME(3) NULL,
    ADD COLUMN `granted_at` DATETIME(3) NULL;

-- CreateIndex: 补偿扫描（status=paid 且 grant_state IN (pending, failed)）
CREATE INDEX `purchases_status_grant_state_grant_next_retry_at_idx`
    ON `purchases`(`status`, `grant_state`, `grant_next_retry_at`);

-- CreateIndex: 按商品统计销售
CREATE INDEX `purchases_product_id_idx` ON `purchases`(`product_id`);
